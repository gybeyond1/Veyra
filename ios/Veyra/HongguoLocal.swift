import Foundation
import Compression
#if canImport(AVFoundation)
import AVFoundation
#endif

// 红果本地优先（iOS）：v5 签名 + 匿名设备注册 + 详情/取流直连 + CENC 边下边解。
// 协议与安卓 HongguoDirect/HongguoAppApi/HongguoV5、桌面 desktop/server/hongguo-{v5,local,app}.js 同源：
//   1) log5-applog-lf ttEncrypt 注册匿名设备（照抄安卓 HongguoDirect.register，含激活步），
//      身份落盘复用 7 天，克制重试：同身份重试一次、连续三轮全空才丢身份、6 秒冷却；
//   2) 详情 video_detail/album_detail 走安卓 HongguoAppApi.post 原序：签名轮
//      （sign 三域名 a/b/c → signPlayback 三域名，首个非空 JSON 即停）失败
//      就 dropIdentity 换新身份重试，共 3 次，再不行回退旧无签名读接口；
//      无冷却、无探针、无总预算封顶（282-288 自创口径已撤）；
//   3) 取流 multi_video_model 主接口（gzip 正文 + signPlayback）→ video_tab GET → b 域主接口，
//      同一身份重试一轮，连续三轮全空丢身份（与安卓 HongguoDirect.fetch 同序）；
//   4) 直链是 CENC 加密 mp4，AVPlayer 不能直接播：用 AVAssetResourceLoaderDelegate 按 Range 拉取、
//      按 third_party MediaCrypto 同算法改 moov（encv/enca→frma 原编码、sinf→free）+ AES-CTR 解样本。
// MD5/SHA-512/AES 均自带实现，不依赖 CryptoKit/CommonCrypto，签名可离线对拍桌面 JS 版。

// MARK: - 字节工具

typealias HGBytes = [UInt8]

func hgHex(_ s: String) -> HGBytes {
    var out: HGBytes = []
    out.reserveCapacity(s.count / 2)
    var idx = s.startIndex
    while idx < s.endIndex {
        let next = s.index(idx, offsetBy: 2, limitedBy: s.endIndex) ?? s.endIndex
        out.append(UInt8(s[idx..<next], radix: 16) ?? 0)
        idx = next
    }
    return out
}
func hgHexText(_ d: HGBytes) -> String { d.map { String(format: "%02x", $0) }.joined() }
/// 严格 hex（安卓 Bytes.hex 同口径）：任一对非 hex 返回 nil。
/// hgHex 静默填 0 会把错 key 当成功，样本解成垃圾、AVPlayer failed 且无回退。
func hgHexStrict(_ s: String) -> HGBytes? {
    guard s.count % 2 == 0 else { return nil }
    var out: HGBytes = []
    var idx = s.startIndex
    while idx < s.endIndex {
        let next = s.index(idx, offsetBy: 2)
        guard let byte = UInt8(s[idx..<next], radix: 16) else { return nil }
        out.append(byte)
        idx = next
    }
    return out
}
/// 宽松 base64（安卓 Bytes.decode64 / Node Buffer 同口径）：url-safe 字母表
/// 归一、跳过空白与非法字符、缺 padding 自动补。Swift Data(base64Encoded:)
/// 是严格模式，spade_a/key_seed 带 -_ 或缺 padding 时整串返回 nil，
/// key 派生失败会把 CENC 加密流当明文塞给 AVPlayer（选集正常播不了）。
func hgDecode64(_ value: String) -> HGBytes? {
    var cleaned = ""
    for c in value {
        switch c {
        case "-": cleaned.append("+")
        case "_": cleaned.append("/")
        case "A"..."Z", "a"..."z", "0"..."9", "+", "/", "=":
            cleaned.append(c)
        default: break
        }
    }
    while cleaned.count % 4 != 0 { cleaned.append("=") }
    guard let data = Data(base64Encoded: cleaned) else { return nil }
    return Array(data)
}
func hgLE32(_ v: UInt32) -> HGBytes {
    [UInt8(v & 255), UInt8((v >> 8) & 255), UInt8((v >> 16) & 255), UInt8((v >> 24) & 255)]
}
func hgBE32(_ v: UInt32) -> HGBytes {
    [UInt8((v >> 24) & 255), UInt8((v >> 16) & 255), UInt8((v >> 8) & 255), UInt8(v & 255)]
}
func hgLE64(_ v: UInt64) -> HGBytes { (0..<8).map { UInt8((v >> UInt64(8 * $0)) & 255) } }
func hgI32BE(_ d: HGBytes, _ at: Int) -> Int32 {
    Int32(bitPattern: (UInt32(d[at]) << 24) | (UInt32(d[at + 1]) << 16)
          | (UInt32(d[at + 2]) << 8) | UInt32(d[at + 3]))
}
func hgI32LE(_ d: HGBytes, _ at: Int) -> Int32 {
    Int32(bitPattern: UInt32(d[at]) | (UInt32(d[at + 1]) << 8)
          | (UInt32(d[at + 2]) << 16) | (UInt32(d[at + 3]) << 24))
}
func hgI64LE(_ d: HGBytes, _ at: Int) -> UInt64 {
    var v: UInt64 = 0
    for i in stride(from: 7, through: 0, by: -1) { v = (v << 8) | UInt64(d[at + i]) }
    return v
}
/// Java int32 左旋（移位量按 31 掩码，与 JS rol 一致）。
func hgRol(_ v: Int32, _ b: Int32) -> Int32 {
    let n = UInt32(bitPattern: b) & 31
    if n == 0 { return v }
    let u = UInt32(bitPattern: v)
    return Int32(bitPattern: (u << n) | (u >> (32 - n)))
}
func hgRor(_ v: Int32, _ b: Int32) -> Int32 {
    hgRol(v, Int32(bitPattern: (32 - (UInt32(bitPattern: b) & 31)) & 31))
}
func hgRandom32() -> UInt32 {
    var g = SystemRandomNumberGenerator()
    return UInt32.random(in: UInt32.min...UInt32.max, using: &g)
}

// MARK: - MD5（自带实现）

func hgMD5(_ input: HGBytes) -> HGBytes {
    let s: [UInt32] = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
                       5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
                       4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
                       6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21]
    let k: [UInt32] = (0..<64).map {
        UInt32(floor(abs(sin(Double($0 + 1))) * 4294967296.0))
    }
    var msg = input
    let bitLen = UInt64(input.count) &* 8
    msg.append(0x80)
    while msg.count % 64 != 56 { msg.append(0) }
    msg.append(contentsOf: hgLE64(bitLen))
    var a0: UInt32 = 0x67452301, b0: UInt32 = 0xefcdab89
    var c0: UInt32 = 0x98badcfe, d0: UInt32 = 0x10325476
    for chunkStart in stride(from: 0, to: msg.count, by: 64) {
        var m = [UInt32](repeating: 0, count: 16)
        for i in 0..<16 {
            m[i] = UInt32(msg[chunkStart + i * 4])
                | (UInt32(msg[chunkStart + i * 4 + 1]) << 8)
                | (UInt32(msg[chunkStart + i * 4 + 2]) << 16)
                | (UInt32(msg[chunkStart + i * 4 + 3]) << 24)
        }
        var a = a0, b = b0, c = c0, d = d0
        for i in 0..<64 {
            let f: UInt32
            let g: Int
            switch i / 16 {
            case 0: f = (b & c) | (~b & d); g = i
            case 1: f = (d & b) | (~d & c); g = (5 * i + 1) % 16
            case 2: f = b ^ c ^ d; g = (3 * i + 5) % 16
            default: f = c ^ (b | ~d); g = (7 * i) % 16
            }
            let tmp = d
            d = c
            c = b
            let sum = a &+ f &+ k[i] &+ m[g]
            b = b &+ ((sum << s[i]) | (sum >> (32 - s[i])))
            a = tmp
        }
        a0 &+= a; b0 &+= b; c0 &+= c; d0 &+= d
    }
    return hgLE32(a0) + hgLE32(b0) + hgLE32(c0) + hgLE32(d0)
}

// MARK: - SHA-512（decryptUrl 的 KDF 用）

func hgSHA512(_ input: HGBytes) -> HGBytes {
    let k: [UInt64] = [
        0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc,
        0x3956c25bf348b538, 0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118,
        0xd807aa98a3030242, 0x12835b0145706fbe, 0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2,
        0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235, 0xc19bf174cf692694,
        0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65,
        0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5,
        0x983e5152ee66dfab, 0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4,
        0xc6e00bf33da88fc2, 0xd5a79147930aa725, 0x06ca6351e003826f, 0x142929670a0e6e70,
        0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed, 0x53380d139d95b3df,
        0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
        0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30,
        0xd192e819d6ef5218, 0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8,
        0x19a4c116b8d2d0c8, 0x1e376c085141ab53, 0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8,
        0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373, 0x682e6ff3d6b2b8a3,
        0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec,
        0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b,
        0xca273eceea26619c, 0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178,
        0x06f067aa72176fba, 0x0a637dc5a2c898a6, 0x113f9804bef90dae, 0x1b710b35131c471b,
        0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc, 0x431d67c49c100d4c,
        0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817]
    var h: [UInt64] = [0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b,
                       0xa54ff53a5f1d36f1, 0x510e527fade682d1, 0x9b05688c2b3e6c1f,
                       0x1f83d9abfb41bd6b, 0x5be0cd19137e2179]
    var msg = input
    let bitLen = UInt64(input.count) &* 8
    msg.append(0x80)
    while msg.count % 128 != 112 { msg.append(0) }
    msg.append(contentsOf: [UInt8](repeating: 0, count: 8))
    for i in stride(from: 7, through: 0, by: -1) {
        msg.append(UInt8((bitLen >> UInt64(8 * i)) & 255))
    }
    func rotr(_ x: UInt64, _ n: UInt64) -> UInt64 { (x >> n) | (x << (64 - n)) }
    for chunkStart in stride(from: 0, to: msg.count, by: 128) {
        var w = [UInt64](repeating: 0, count: 80)
        for i in 0..<16 {
            var v: UInt64 = 0
            for j in 0..<8 { v = (v << 8) | UInt64(msg[chunkStart + i * 8 + j]) }
            w[i] = v
        }
        for i in 16..<80 {
            let s0 = rotr(w[i - 15], 1) ^ rotr(w[i - 15], 8) ^ (w[i - 15] >> 7)
            let s1 = rotr(w[i - 2], 19) ^ rotr(w[i - 2], 61) ^ (w[i - 2] >> 6)
            w[i] = w[i - 16] &+ s0 &+ w[i - 7] &+ s1
        }
        var a = h[0], b = h[1], c = h[2], d = h[3]
        var e = h[4], f = h[5], g = h[6], hh = h[7]
        for i in 0..<80 {
            let s1 = rotr(e, 14) ^ rotr(e, 18) ^ rotr(e, 41)
            let ch = (e & f) ^ (~e & g)
            let t1 = hh &+ s1 &+ ch &+ k[i] &+ w[i]
            let s0 = rotr(a, 28) ^ rotr(a, 34) ^ rotr(a, 39)
            let maj = (a & b) ^ (a & c) ^ (b & c)
            let t2 = s0 &+ maj
            hh = g; g = f; f = e; e = d &+ t1
            d = c; c = b; b = a; a = t1 &+ t2
        }
        h[0] &+= a; h[1] &+= b; h[2] &+= c; h[3] &+= d
        h[4] &+= e; h[5] &+= f; h[6] &+= g; h[7] &+= hh
    }
    var out: HGBytes = []
    for v in h {
        for i in stride(from: 7, through: 0, by: -1) {
            out.append(UInt8((v >> UInt64(8 * i)) & 255))
        }
    }
    return out
}

// MARK: - AES-128（CENC CTR 解密 + decryptUrl CBC 解密）

enum HGAES {
    static let sbox: HGBytes = {
        var box = HGBytes(repeating: 0, count: 256)
        var p: UInt8 = 1
        var q: UInt8 = 1
        func rotl(_ v: UInt8, _ n: UInt8) -> UInt8 {
            (v << n) | (v >> (8 - n))
        }
        repeat {
            let pHigh: UInt8 = (p & 0x80) != 0 ? 0x1b : 0
            p = p ^ (p << 1) ^ pHigh
            q ^= q << 1
            q ^= q << 2
            q ^= q << 4
            let qHigh: UInt8 = (q & 0x80) != 0 ? 0x09 : 0
            q ^= qHigh
            let x: UInt8 = q ^ rotl(q, 1) ^ rotl(q, 2) ^ rotl(q, 3)
                ^ rotl(q, 4) ^ 0x63
            box[Int(p)] = x
        } while p != 1
        box[0] = 0x63
        return box
    }()
    static let invSbox: HGBytes = {
        var inv = HGBytes(repeating: 0, count: 256)
        for i in 0..<256 { inv[Int(sbox[i])] = UInt8(i) }
        return inv
    }()
    private static func xtime(_ x: UInt8) -> UInt8 {
        (x << 1) ^ ((x & 0x80) != 0 ? 0x1b : 0)
    }
    // MixColumns 只用 ×2/×3：预计算查表，替代每字节 gfMul 逐位循环
    // （纯 Swift AES 是边下边解的 CPU 大头，1MB=65536 块）。
    private static let mul2: HGBytes = (0...255).map { xtime(UInt8($0)) }
    private static let mul3: HGBytes = (0...255).map {
        xtime(UInt8($0)) ^ UInt8($0)
    }
    private static func gfMul(_ a: UInt8, _ b: UInt8) -> UInt8 {
        var a = a, b = b, r: UInt8 = 0
        while b != 0 {
            if b & 1 != 0 { r ^= a }
            a = xtime(a); b >>= 1
        }
        return r
    }
    private static func expandKey(_ key: HGBytes) -> [HGBytes] {
        var w = key
        var rcon: UInt8 = 1
        while w.count < 176 {
            var t = Array(w[(w.count - 4)..<w.count])
            if w.count % 16 == 0 {
                t = [sbox[Int(t[1])] ^ rcon, sbox[Int(t[2])],
                     sbox[Int(t[3])], sbox[Int(t[0])]]
                rcon = xtime(rcon)
            }
            for i in 0..<4 { w.append(w[w.count - 16] ^ t[i]) }
        }
        return stride(from: 0, to: 176, by: 16).map { Array(w[$0..<($0 + 16)]) }
    }
    private static func addRoundKey(_ state: inout HGBytes, _ rk: HGBytes) {
        for i in 0..<16 { state[i] ^= rk[i] }
    }
    static func encryptBlock(key: HGBytes, _ block: HGBytes) -> HGBytes {
        encryptBlock(rks: expandKey(key), block)
    }
    /// ShiftRows 原地置换（new=[0,5,10,15,4,9,14,3,8,13,2,7,12,1,6,11]，
    /// 0/4/8/12 不动）：旧实现每轮分配新数组，10 轮×65536 块/MB。
    private static func shiftRows(_ s: inout HGBytes) {
        let t1 = s[5], t2 = s[10], t3 = s[15]
        let t5 = s[9], t6 = s[14], t7 = s[3]
        let t9 = s[13], t10 = s[2], t11 = s[7]
        let t13 = s[1], t14 = s[6], t15 = s[11]
        s[1] = t1; s[2] = t2; s[3] = t3
        s[5] = t5; s[6] = t6; s[7] = t7
        s[9] = t9; s[10] = t10; s[11] = t11
        s[13] = t13; s[14] = t14; s[15] = t15
    }
    private static func encryptBlock(rks: [HGBytes], _ block: HGBytes) -> HGBytes {
        var s = block
        addRoundKey(&s, rks[0])
        for round in 1..<10 {
            for i in 0..<16 { s[i] = sbox[Int(s[i])] }
            shiftRows(&s)
            for c in 0..<4 {
                let a0 = s[c * 4], a1 = s[c * 4 + 1]
                let a2 = s[c * 4 + 2], a3 = s[c * 4 + 3]
                s[c * 4] = mul2[Int(a0)] ^ mul3[Int(a1)] ^ a2 ^ a3
                s[c * 4 + 1] = a0 ^ mul2[Int(a1)] ^ mul3[Int(a2)] ^ a3
                s[c * 4 + 2] = a0 ^ a1 ^ mul2[Int(a2)] ^ mul3[Int(a3)]
                s[c * 4 + 3] = mul3[Int(a0)] ^ a1 ^ a2 ^ mul2[Int(a3)]
            }
            addRoundKey(&s, rks[round])
        }
        for i in 0..<16 { s[i] = sbox[Int(s[i])] }
        shiftRows(&s)
        addRoundKey(&s, rks[10])
        return s
    }
    static func decryptBlock(key: HGBytes, _ block: HGBytes) -> HGBytes {
        let rks = expandKey(key)
        var s = block
        addRoundKey(&s, rks[10])
        for round in stride(from: 9, through: 1, by: -1) {
            s = [s[0], s[13], s[10], s[7], s[4], s[1], s[14], s[11],
                 s[8], s[5], s[2], s[15], s[12], s[9], s[6], s[3]]
            for i in 0..<16 { s[i] = invSbox[Int(s[i])] }
            addRoundKey(&s, rks[round])
            for c in 0..<4 {
                let a = Array(s[(c * 4)..<(c * 4 + 4)])
                s[c * 4] = gfMul(a[0], 14) ^ gfMul(a[1], 11) ^ gfMul(a[2], 13) ^ gfMul(a[3], 9)
                s[c * 4 + 1] = gfMul(a[0], 9) ^ gfMul(a[1], 14) ^ gfMul(a[2], 11) ^ gfMul(a[3], 13)
                s[c * 4 + 2] = gfMul(a[0], 13) ^ gfMul(a[1], 9) ^ gfMul(a[2], 14) ^ gfMul(a[3], 11)
                s[c * 4 + 3] = gfMul(a[0], 11) ^ gfMul(a[1], 13) ^ gfMul(a[2], 9) ^ gfMul(a[3], 14)
            }
        }
        s = [s[0], s[13], s[10], s[7], s[4], s[1], s[14], s[11],
             s[8], s[5], s[2], s[15], s[12], s[9], s[6], s[3]]
        for i in 0..<16 { s[i] = invSbox[Int(s[i])] }
        addRoundKey(&s, rks[0])
        return s
    }
    // 轮密钥缓存：subsample 小段密集时每段 expandKey 开销放大（安卓走原生 AES）。
    private static var rkCacheKey: HGBytes = []
    private static var rkCache: [HGBytes] = []
    private static let rkLock = NSLock()
    private static func roundKeys(_ key: HGBytes) -> [HGBytes] {
        rkLock.lock(); defer { rkLock.unlock() }
        if rkCacheKey == key, !rkCache.isEmpty { return rkCache }
        let rks = expandKey(key)
        rkCacheKey = key
        rkCache = rks
        return rks
    }
    /// AES-CTR（大端计数器，与 CENC 一致）：加解密同操作。
    static func ctr(key: HGBytes, iv: HGBytes, data: HGBytes) -> HGBytes {
        var out = HGBytes(repeating: 0, count: data.count)
        var counter = iv
        var at = 0
        let rks = roundKeys(key)
        while at < data.count {
            let stream = encryptBlock(rks: rks, counter)
            let take = min(16, data.count - at)
            for i in 0..<take { out[at + i] = data[at + i] ^ stream[i] }
            at += take
            var i = 15
            while i >= 0 {
                counter[i] &+= 1
                if counter[i] != 0 { break }
                i -= 1
            }
        }
        return out
    }
    /// AES-CBC 加密（ttEncrypt 注册报文，data 须已 PKCS#7 补齐到 16 倍数）。
    static func cbcEncrypt(key: HGBytes, iv: HGBytes, data: HGBytes) -> HGBytes {
        var out: HGBytes = []
        var prev = iv
        var at = 0
        while at + 16 <= data.count {
            var block = Array(data[at..<(at + 16)])
            for i in 0..<16 { block[i] ^= prev[i] }
            let enc = encryptBlock(key: key, block)
            out.append(contentsOf: enc)
            prev = enc
            at += 16
        }
        return out
    }
    static func cbcDecrypt(key: HGBytes, iv: HGBytes, data: HGBytes) -> HGBytes {
        var out: HGBytes = []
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
}

// MARK: - v5 签名（桌面 hongguo-v5.js / 安卓 HongguoV5 逐字节移植）

enum HongguoV5 {
    static let layoutVeyra = 1
    static let layoutOpenEmulator = 2
    static let appUA = "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"

    private static let magic = hgHex("2d4b4fca49750d433fb5ae2c226dcc56")
    private static let license = "646637794"
    private static let signKey = hgHex("b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d")
    private static let ohgMagic = hgHex("f7e85ffad7d7dc3bd62ac87057cf6118")
    private static let ohgLicense = "AXYQOS6n2m60x1fVZHIrH3iol"
    private static let ohgSignKey = hgHex("8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5")
    private static let ohgFlags = hgHex("0000000000000000") // 干净真机全零，2026-12 起服务端查风险标志
    private static let veyraFlags = hgHex("4480000000000000")
    private static let ohgStatus: Int64 = 369
    private static let ohgJSON = "{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":2398682137,\"vpn\":0,\"sts\":27,\"kd\":0,\"fkd\":1963693275,\"pd\":1442983616,\"lp\":\"2|520830913092|521433182354|2078052786776|1081701896\",\"fl\":\"0|0|2523408538|2586339478|997724116|0|0|0|0|606600138\",\"dyn\":\"\",\"do\":0,\"tk\":true}"
    private static let veyraJSON = "{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":11,\"vpn\":0,\"kd\":0,\"dyn\":\"\",\"do\":1,\"tk\":true}"

    private static let sbox: HGBytes = hgHex(
        "53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d"
        + "f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a"
        + "80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d"
        + "d12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912"
        + "38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65"
        + "b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe"
        + "1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8"
        + "94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc"
        + "d759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d"
        + "e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e"
        + "47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28"
        + "8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5"
        + "d09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9"
        + "1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f"
        + "d830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168"
        + "1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e")

    private static let hashTable: [UInt32] = [
        0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
        0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
        0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
        0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
        0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
        0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
        0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
        0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586]
    private static let aesCon: [[Int]] = [[2, 0, 3, 1], [1, 3, 2, 0], [3, 2, 1, 0], [2, 3, 1, 0]]
    private static let aesOrder: [[Int]] = [
        [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
        [0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7],
        [0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7],
        [0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7]]
    private static let aesInitial: [UInt32] = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9]
    private static let aesWire = [6, 5, 3, 4, 2, 7, 1, 0]
    private static let aesCompact = [1, 7, 3, 6, 2, 0, 4, 5]

    /// 有序参数表（JS 对象展开语义：已有键原地改值，新键追加到尾）。
    typealias Params = [(String, String)]
    static func setParam(_ params: inout Params, _ key: String, _ value: String) {
        if let at = params.firstIndex(where: { $0.0 == key }) {
            params[at].1 = value
        } else {
            params.append((key, value))
        }
    }
    static func param(_ params: Params, _ key: String) -> String {
        params.first(where: { $0.0 == key })?.1 ?? ""
    }

    static let device: Params = [
        ("iid", "1905892595382586"), ("device_id", "1905892595378490"), ("ac", "wifi"),
        ("channel", "update_64"), ("aid", "8662"), ("app_name", "novelread"),
        ("version_code", "71332"), ("version_name", "7.1.3.32"),
        ("device_platform", "android"), ("os", "android"), ("ssmix", "a"),
        ("device_type", "25053RT47C"), ("device_brand", "Redmi"), ("language", "zh"),
        ("os_api", "36"), ("os_version", "16"), ("manifest_version_code", "71332"),
        ("resolution", "1280*2772"), ("dpi", "520"), ("update_version_code", "71332"),
        ("host_abi", "arm64-v8a"), ("dragon_device_type", "phone"), ("pv_player", "71332"),
        ("compliance_status", "0"), ("need_personal_recommend", "1"),
        ("player_so_load", "1"), ("is_android_pad_screen", "0")]

    // 进程级 nonce / 启动时间（对齐 Java 静态初始化）；var 便于离线对拍注入。
    static var processNonce: String = {
        let bytes = (0..<18).map { _ in UInt8(hgRandom32() & 255) }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }()
    static var processStarted: Int64 = Int64(Date().timeIntervalSince1970 * 1000)

    // MARK: SM3
    static func sm3(_ input: HGBytes) -> HGBytes {
        let iv: [UInt32] = [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
                            0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e]
        func p0(_ x: Int32) -> Int32 { x ^ hgRol(x, 9) ^ hgRol(x, 17) }
        func p1(_ x: Int32) -> Int32 { x ^ hgRol(x, 15) ^ hgRol(x, 23) }
        let total = ((input.count + 9 + 63) / 64) * 64
        var message = HGBytes(repeating: 0, count: total)
        message.replaceSubrange(0..<input.count, with: input)
        message[input.count] = 0x80
        let bits = UInt64(input.count) &* 8
        for i in 0..<8 { message[total - 1 - i] = UInt8((bits >> UInt64(8 * i)) & 255) }
        var v = iv.map { Int32(bitPattern: $0) }
        var w = [Int32](repeating: 0, count: 68)
        var w1 = [Int32](repeating: 0, count: 64)
        for off in stride(from: 0, to: total, by: 64) {
            for i in 0..<16 { w[i] = hgI32BE(message, off + i * 4) }
            for i in 16..<68 {
                w[i] = p1(w[i - 16] ^ w[i - 9] ^ hgRol(w[i - 3], 15))
                    ^ hgRol(w[i - 13], 7) ^ w[i - 6]
            }
            for i in 0..<64 { w1[i] = w[i] ^ w[i + 4] }
            var a = v[0], b = v[1], c = v[2], d = v[3]
            var e = v[4], f = v[5], g = v[6], h = v[7]
            for j in 0..<64 {
                let t: Int32 = j < 16 ? 0x79cc4519 : 0x7a879d8a
                let ss1 = hgRol(hgRol(a, 12) &+ e &+ hgRol(t, Int32(j)), 7)
                let ss2 = ss1 ^ hgRol(a, 12)
                let ff: Int32 = j < 16 ? (a ^ b ^ c) : ((a & b) | (a & c) | (b & c))
                let gg: Int32 = j < 16 ? (e ^ f ^ g) : ((e & f) | (~e & g))
                let tt1 = ff &+ d &+ ss2 &+ w1[j]
                let tt2 = gg &+ h &+ ss1 &+ w[j]
                d = c; c = hgRol(b, 9); b = a; a = tt1
                h = g; g = hgRol(f, 19); f = e; e = p0(tt2)
            }
            v[0] ^= a; v[1] ^= b; v[2] ^= c; v[3] ^= d
            v[4] ^= e; v[5] ^= f; v[6] ^= g; v[7] ^= h
        }
        var out: HGBytes = []
        for word in v { out.append(contentsOf: hgBE32(UInt32(bitPattern: word))) }
        return out
    }

    // MARK: hashF13
    private static func getIv(_ initial: Int32, _ data: HGBytes) -> Int32 {
        var value = initial
        for i in 0..<data.count {
            let item = Int32(data[i])
            if i & 1 == 0 {
                value = Int32(bitPattern: UInt32(bitPattern: value) >> 4)
                    ^ value ^ (value << 6) ^ item
            } else {
                value = ~(Int32(bitPattern: UInt32(bitPattern: value) >> 7)
                          ^ value ^ (item | (value << 12)))
            }
        }
        return value
    }
    private static func ivOf(_ query: HGBytes, _ body: HGBytes, _ ts: Int32) -> Int32 {
        getIv(getIv(getIv(0x20230928, query), body), hgLE32(UInt32(bitPattern: ts)))
    }
    static func branch(query: String, body: HGBytes?, ts: Int32) -> Int {
        let low = ivOf(sm3(Array(query.utf8)),
                       body == nil ? HGBytes(repeating: 0, count: 16) : hgMD5(body!),
                       ts) & 15
        return low == 12 ? 0 : 1
    }
    private static func sumMd5(_ data: HGBytes) -> Int32 {
        var check: Int32 = 0x20220420
        for i in 0..<12 {
            let temp = Int32(bitPattern: UInt32(bitPattern: check)
                             >> UInt32(i & 1 == 0 ? 3 : 5)) ^ check
            if i & 1 == 0 {
                check = Int32(data[i]) ^ (check << 7)
            } else {
                check = ~(Int32(data[i]) | (check << 11))
            }
            check ^= temp
        }
        return (check | 4) ^ 0x1000000
    }
    static func hashF13(query: HGBytes, body: HGBytes, ts: Int32) -> HGBytes {
        let ivv = ivOf(query, body, ts)
        _ = ivv
        let seedBase: UInt32 = 0x9d4a97c2
        let count = Int32(bitPattern: seedBase) &+ ts
        var table = [Int32](repeating: 0, count: 64)
        for i in 0..<64 {
            table[i] = hgRor(Int32(bitPattern: hashTable[i]), count &+ 1)
        }
        let shift = (count &+ 2) & 7
        let pads: [Int32] = [0xfa, 0x45, 0x61, 0xd7]
        var pad = HGBytes(repeating: 0, count: 4)
        for i in 0..<4 {
            pad[i] = UInt8(((pads[i] | (pads[i] << 8)) >> shift) & 255)
        }
        let data = query + body + hgLE32(UInt32(bitPattern: ts)) + pad
            + hgHex("00000000000001a0")
        let words = data.count / 4
        var di = [Int32](repeating: 0, count: words + 112)
        for i in 0..<words { di[i] = hgI32BE(data, i * 4) }
        for i in 0..<112 {
            let x = di[i + 1], y = di[i + 14]
            di[words + i] = di[i] &+ di[i + 9]
                &+ (hgRol(x, 14) ^ hgRol(x, 25)
                    ^ Int32(bitPattern: UInt32(bitPattern: x) >> 3))
                &+ (hgRol(y, 13) ^ hgRol(y, 15)
                    ^ Int32(bitPattern: UInt32(bitPattern: y) >> 10))
        }
        var initial: [Int32] = [0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f,
                                984304912, Int32(bitPattern: 3005047866),
                                Int32(bitPattern: 2874125293),
                                Int32(bitPattern: 2152413264)]
        for i in 0..<8 { initial[i] = hgRor(initial[i], count) }
        let chosen = [96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7]
        var state = initial
        for i in 0..<chosen[0] {
            let base = seedBase &+ UInt32(i)
            let n1 = ((state[chosen[3]] ^ state[chosen[4]]) & state[chosen[1]])
                ^ state[chosen[3]]
            let n2 = hgRol(state[chosen[1]], 26) ^ hgRol(state[chosen[1]], 21)
                ^ hgRol(state[chosen[1]], 7)
            let n4 = di[Int(base & 127)] &+ n1 &+ n2
                &+ table[Int(base & 63)] &+ state[chosen[5]]
            let n5 = hgRol(state[chosen[2]], 30) ^ hgRol(state[chosen[2]], 19)
                ^ hgRol(state[chosen[2]], 10)
            let n6 = (state[chosen[2]] & state[chosen[6]])
                | ((state[chosen[2]] | state[chosen[6]]) & state[chosen[7]])
            let moved = state[chosen[9]]
            state.remove(at: chosen[9])
            state.insert(moved, at: 0)
            state[chosen[10]] = n5 &+ n6 &+ n4
            state[chosen[8]] = moved &+ n4
        }
        var ret: HGBytes = []
        for i in 0..<8 {
            ret.append(contentsOf: hgBE32(UInt32(bitPattern: state[i] &+ initial[i])))
        }
        var folded = HGBytes(repeating: 0, count: 16)
        for i in 0..<16 { folded[i] = ret[i] ^ ret[i + 16] }
        return folded + hgLE32(UInt32(bitPattern: sumMd5(folded) | 0x20))
    }

    // MARK: 自研 AES 变体（medusa 用）
    struct Cipher {
        let box: HGBytes
        let con: [Int]
        let order: [Int]
        let keys: [[Int]]
        init(key: HGBytes, ts: Int32) {
            let word = Int(UInt32(bitPattern: ts) & 3)
            box = Array(HongguoV5.sbox[(word * 256)..<(word * 256 + 256)])
            con = HongguoV5.aesCon[word]
            order = HongguoV5.aesOrder[word]
            let initial = HongguoV5.aesInitial[word]
            let seed = hgLE32(initial)
            var expanded = [Int](repeating: 0, count: 48)
            for i in 0..<16 { expanded[i] = Int(seed[i % 4] ^ key[i]) }
            var rounds = 8
            for i in 4..<12 {
                let at = 4 * (i - 1)
                var a = expanded[at], b = expanded[at + 1]
                var c = expanded[at + 2], d = expanded[at + 3]
                if i & 3 == 0 {
                    let swap = Int(((initial >> UInt32(rounds & 24))
                                    ^ UInt32(box[b])) & 255)
                    b = Int(box[c]); c = Int(box[d]); d = Int(box[a]); a = swap
                }
                rounds += 2
                expanded[at + 4] = a ^ expanded[at - 12]
                expanded[at + 5] = b ^ expanded[at - 11]
                expanded[at + 6] = c ^ expanded[at - 10]
                expanded[at + 7] = d ^ expanded[at - 9]
            }
            keys = stride(from: 0, to: 48, by: 4).map {
                Array(expanded[$0..<($0 + 4)])
            }
        }
        private func xt(_ v: Int) -> Int {
            ((v << 1) ^ ((v & 128) != 0 ? 0x1b : 0)) & 255
        }
        private func addCon(_ rows: inout [[Int]], _ offset: Int) {
            for i in 0..<4 {
                for j in 0..<4 { rows[i][j] ^= keys[offset + i][con[j]] }
            }
        }
        func block(_ value: HGBytes) -> HGBytes {
            var rows = (0..<4).map { i in (0..<4).map { j in Int(value[i * 4 + j]) } }
            addCon(&rows, 0)
            for round in 1...2 {
                for i in 0..<4 {
                    for j in 0..<4 { rows[i][j] = Int(box[rows[i][j]]) }
                }
                let before = rows
                for i in 0..<4 { rows[i] = before[con[i]] }
                let flat = rows.flatMap { $0 }
                for i in 0..<16 { rows[i / 4][i % 4] = flat[order[i]] }
                if round == 1 {
                    for i in 0..<4 {
                        let old = rows[i]
                        for j in 0..<4 { rows[i][j] = old[con[j]] }
                    }
                    for i in 0..<4 {
                        let t = rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i]
                        let head = rows[0][i]
                        rows[0][i] ^= t ^ xt(rows[0][i] ^ rows[1][i])
                        rows[1][i] ^= t ^ xt(rows[1][i] ^ rows[2][i])
                        rows[2][i] ^= t ^ xt(rows[2][i] ^ rows[3][i])
                        rows[3][i] ^= t ^ xt(rows[3][i] ^ head)
                    }
                }
                addCon(&rows, round * 4)
            }
            var out = HGBytes(repeating: 0, count: 16)
            for i in 0..<4 {
                for j in 0..<4 {
                    out[i * 4 + j] = UInt8((rows[i][j] ^ keys[4 + i][j]) & 255)
                }
            }
            return out
        }
        func encrypt(source: HGBytes, iv: HGBytes) -> HGBytes {
            var plain = HGBytes(repeating: 0, count: 32)
            for i in 0..<31 {
                for j in 0..<8 {
                    let bit = (source[i * 8 + j] >> UInt8(HongguoV5.aesWire[j])) & 1
                    plain[i] |= bit << UInt8(HongguoV5.aesCompact[j])
                }
            }
            plain[31] = 1
            func xor(_ a: HGBytes, _ b: HGBytes) -> HGBytes {
                zip(a, b).map { $0 ^ $1 }
            }
            let first = block(xor(Array(plain[0..<16]), iv))
            let second = block(xor(Array(plain[16..<32]), first))
            let key = first + second
            var out = source
            for i in 0..<31 {
                for j in 0..<8 {
                    let at = i * 8 + j
                    let bit = (key[i] >> UInt8(HongguoV5.aesCompact[j])) & 1
                    out[at] = (out[at] & ~(UInt8(1) << UInt8(HongguoV5.aesWire[j])))
                        | (bit << UInt8(HongguoV5.aesWire[j]))
                }
            }
            return [key[31]] + out
        }
    }

    // MARK: 字节混淆
    static func xmxor(data: HGBytes, key: HGBytes) -> HGBytes {
        let size = data.count
        var encoded = [Int](repeating: 0, count: size)
        for i in 0..<size {
            let at = (i * 4) & 28
            let d0 = Int(key[at]), d1 = Int(key[at + 1])
            let value = Int(data[i])
            var mixed = ((((value << 4) | (value >> 4)) & 255) + d0) & 255
            mixed = ((~mixed) ^ d1) & 255
            mixed = (((mixed << 3) | (mixed >> 5)) & 255)
            mixed = (mixed + d1) & 255
            mixed = (mixed ^ d0) & 255
            encoded[size - i - 1] = (~mixed) & 255
        }
        let last = encoded[size - 1] ^ encoded[size - 2]
        let first = encoded[0]
        encoded[0] = ((~last) + first) & 255
        encoded[1] = ((encoded[0] ^ encoded[size - 1] ^ 254) + encoded[1]) & 255
        encoded[2] = (encoded[2]
            + ((last - first)
               ^ (((encoded[1] << 3) | (encoded[1] >> 5)) & 255) ^ 2)) & 255
        if size > 4 {
            for i in 0..<(size - 4) {
                let temp = ((((encoded[i + 2] << 3) | (encoded[i + 2] >> 5)) & 255)
                    ^ encoded[i + 1] ^ (i + 3)) & 255
                encoded[i + 3] = ((~temp) + encoded[i + 3]) & 255
            }
        }
        encoded[size - 1] = encoded[size - 1] ^ encoded[size - 2]
        var sum = 0
        for i in 1..<size { sum += encoded[i] }
        encoded[0] = ((encoded[0] ^ encoded[1]) + sum) & 255
        return encoded.map { UInt8($0 & 255) }
    }

    // MARK: protobuf
    struct Proto {
        var parts: HGBytes = []
        private mutating func varint(_ value: UInt64) {
            var remaining = value
            while remaining > 127 {
                parts.append(UInt8((remaining & 127) | 128))
                remaining >>= 7
            }
            parts.append(UInt8(remaining))
        }
        mutating func sint(_ tag: Int, _ value: Int64) {
            varint(UInt64(tag) << 3)
            varint(value < 0 ? UInt64(-value) * 2 - 1 : UInt64(value) * 2)
        }
        mutating func text(_ tag: Int, _ value: String) {
            if value.isEmpty { return }
            bytes(tag, Array(value.utf8))
        }
        mutating func f32(_ tag: Int, _ value: Float) {
            varint((UInt64(tag) << 3) | 5)
            parts.append(contentsOf: hgLE32(value.bitPattern))
        }
        mutating func bytes(_ tag: Int, _ value: HGBytes) {
            if value.isEmpty { return }
            varint((UInt64(tag) << 3) | 2)
            varint(UInt64(value.count))
            parts.append(contentsOf: value)
        }
        mutating func empty(_ tag: Int) {
            varint((UInt64(tag) << 3) | 2)
            varint(0)
        }
        func done() -> HGBytes { parts }
    }
}

extension HongguoV5 {
    // MARK: Helios
    static func helios(ts: Int32, random: UInt32, license: String = license) -> String {
        let ascii = Array(hgHexText(hgMD5(hgLE32(random) + Array("8662".utf8))).utf8)
        let w0 = hgI64LE(ascii, 0), w1 = hgI64LE(ascii, 8)
        let w2 = hgI64LE(ascii, 16), w3 = hgI64LE(ascii, 24)
        func rotR(_ v: UInt64, _ n: UInt64) -> UInt64 { (v >> n) | (v << (64 - n)) }
        var table: [UInt64] = [w0]
        var queue: [UInt64] = [w2, w3]
        var b0 = w0, b8 = w1
        for i in 0..<34 {
            var x8 = (rotR(b8, 8) &+ b0) ^ UInt64(i)
            queue.append(x8)
            x8 ^= rotR(b0, 61)
            table.append(x8)
            b0 = x8
            b8 = queue.removeFirst()
        }
        let text = Array("\(ts)-\(license)-8662".utf8)
        let padding = 16 - (text.count % 16)
        var data = text + HGBytes(repeating: UInt8(padding), count: padding)
        if data.count == text.count { data = text }
        var chunks = hgLE32(random)
        for at in stride(from: 0, to: data.count, by: 16) {
            var a = hgI64LE(data, at), b = hgI64LE(data, at + 8)
            for i in 0..<34 {
                b = table[i] ^ (a &+ rotR(b, 8))
                a = b ^ rotR(a, 61)
            }
            chunks.append(contentsOf: hgLE64(a))
            chunks.append(contentsOf: hgLE64(b))
        }
        return Data(chunks).base64EncodedString()
    }

    // MARK: openhongguo f13V5 摘要
    private static func openVariant(querySm3: HGBytes, bodyMd5: HGBytes,
                                    ts: Int32) -> Int32 {
        ivOf(querySm3, bodyMd5, ts) & 15
    }
    static func openDigestSupported(query: String, body: HGBytes?,
                                    ts: Int32) -> Bool {
        let v = openVariant(querySm3: sm3(Array(query.utf8)),
                            bodyMd5: body == nil
                                ? HGBytes(repeating: 0, count: 16) : hgMD5(body!),
                            ts: ts)
        return v == 5 || v == 12
    }
    private static func openTail(_ head: HGBytes) -> HGBytes {
        var h: Int32 = 0x20220420
        for i in 0..<8 {
            let cb = Int32(head[i])
            if i & 1 == 0 {
                h = (h << 7) ^ cb
                    ^ Int32(bitPattern: UInt32(bitPattern: h) >> 3) ^ h
            } else {
                h = ~(((h << 11) | cb)
                      ^ Int32(bitPattern: UInt32(bitPattern: h) >> 5) ^ h)
            }
        }
        var out = hgLE32(UInt32(bitPattern: h))
        out[0] &= 0xdb
        out[3] ^= 1
        return out
    }
    private static let openIV: [UInt32] = [0x79e0f2fb, 0xc8b52570, 0xebc2f8cd, 0x7c104d93]
    private static let openFinal: [UInt32] = [0x19be4866, 0xe85986b4, 0xe19b326e, 0x71d1d7d4]
    private static let openPad = hgHex("8496779dd4150bf8")
    private static let openK: [UInt32] = [
        0xa7aefe20, 0x7149f1d6, 0x47e4ca07, 0xe9b58f67, 0x93b924de, 0xc614d0f5, 0x38afe0ef, 0xb2bbad73,
        0xe24444c3, 0x9d3aec9b, 0xdf7b37e4, 0xd8b16d40, 0xf8ac31b8, 0x76b9a90b, 0x31d833ee, 0x953fce64,
        0x6a6b2b48, 0x8c138276, 0x6d24a010, 0x18da124b, 0xbbeb82ee, 0x39f7ea56, 0x149f4fe1, 0x229946bc,
        0x0327f309, 0xf4f50e66, 0x62d569aa, 0x78419f92, 0x4db088a7, 0x7430a018, 0xf31d88f4, 0x2f4ed651,
        0x9b13fe59, 0x45c5910d, 0x374bf0ec, 0xd5a5b69e, 0xefaceb16, 0x714f4811, 0x4c98233b, 0xc9e6e7b1,
        0xd0623b3f, 0xdf5e4f6f, 0xccb31244, 0xaddab856, 0x6faf9c9e, 0x62804e10, 0x6fa7e29d, 0x7e429d51,
        0xcdb31e01, 0xb339e419, 0xe497a8a3, 0xebeca6bc, 0x1746cd57, 0xfbf4f54a, 0xd5ea2a8b, 0xb4f02ed2,
        0x0512b192, 0xefad4d29, 0xd59bec05, 0x2a1436e2, 0xfaea73c1, 0x1ebdbae8, 0x8ff257bd, 0x2d59351d]
    private static let openOrder: [Int] = [
        0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
        0, 10, 5, 14, 3, 4, 15, 13, 6, 1, 12, 8, 9, 7, 11, 2,
        8, 10, 3, 1, 14, 3, 7, 2, 5, 0, 13, 9, 11, 4, 15, 12,
        8, 9, 15, 10, 2, 6, 5, 13, 13, 1, 7, 3, 11, 14, 4, 12]
    private static let openShift: [Int32] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
        5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
        4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
        6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21]
    private static func ror8(_ value: UInt8, _ count: Int32) -> UInt8 {
        let c = UInt8(UInt32(bitPattern: count) & 7)
        if c == 0 { return value }
        return (value >> c) | (value << (8 - c))
    }
    private static func openHeadMd5(querySm3: HGBytes, bodyMd5: HGBytes,
                                    ts: Int32) -> HGBytes {
        var inb = HGBytes(repeating: 0, count: 52)
        inb.replaceSubrange(0..<32, with: querySm3[0..<32])
        inb.replaceSubrange(32..<48, with: bodyMd5[0..<16])
        inb.replaceSubrange(48..<52, with: hgLE32(UInt32(bitPattern: ts)))
        let rot = (ts &- 1) & 7
        var pw0: UInt32 = 0, pw1: UInt32 = 0
        for i in 0..<4 {
            pw0 |= UInt32(ror8(openPad[i], rot)) << UInt32(8 * i)
            pw1 |= UInt32(ror8(openPad[4 + i], rot)) << UInt32(8 * i)
        }
        let m: [Int32] = [
            hgI32LE(inb, 36), hgI32LE(inb, 32), Int32(bitPattern: pw0), hgI32LE(inb, 24),
            hgI32LE(inb, 40), hgI32LE(inb, 28), Int32(bitPattern: pw1), hgI32LE(inb, 44),
            hgI32LE(inb, 0), hgI32LE(inb, 4), hgI32LE(inb, 8), 0x1a0,
            hgI32LE(inb, 48), hgI32LE(inb, 16), hgI32LE(inb, 20), hgI32LE(inb, 12)]
        var ivv = [Int32](repeating: 0, count: 4)
        for i in 0..<4 {
            ivv[i] = hgRor(Int32(bitPattern: openIV[i]), ts &+ 2)
        }
        var a = ivv[0], b = ivv[1], c = ivv[2], d = ivv[3]
        for i in 0..<64 {
            let f: Int32
            let q = i / 16
            switch q {
            case 0: f = d ^ (b & (c ^ d))
            case 1: f = c ^ (d & (b ^ c))
            case 2: f = b ^ c ^ d
            default: f = c ^ (b | ~d)
            }
            let k = hgRor(Int32(bitPattern: openK[i]), ts &+ 3 &+ Int32(q))
            let x = a &+ f &+ m[openOrder[i]] &+ k
            let na = d, nb = b &+ hgRol(x, openShift[i]), nc = b, nd = c
            a = na; b = nb; c = nc; d = nd
        }
        let state = [a, b, c, d]
        var out: HGBytes = []
        for i in 0..<4 {
            let word = (ivv[i] &+ state[i])
                ^ hgRor(Int32(bitPattern: openFinal[i]), ts &+ 8)
            out.append(contentsOf: hgLE32(UInt32(bitPattern: word)))
        }
        return out
    }
    static func openDigest(querySm3: HGBytes, bodyMd5: HGBytes,
                           ts: Int32) -> HGBytes {
        let variant = openVariant(querySm3: querySm3, bodyMd5: bodyMd5, ts: ts)
        let head = variant == 5
            ? openHeadMd5(querySm3: querySm3, bodyMd5: bodyMd5, ts: ts)
            : Array(hashF13(query: querySm3, body: bodyMd5, ts: ts)[0..<16])
        return head + openTail(head)
    }

    // MARK: Medusa

    private static var medusaCount: Int64 = 20 + Int64(Date().timeIntervalSince1970 * 1000) % 100
    private static func nextMedusaCount() -> Int64 { medusaCount += 1; return medusaCount }

    /// openhongguo 0.4.2 真机布局 env（Device != nil 分支）。
    private static func openDeviceEnv(ts: Int32, deviceId: String,
                                      launchMillis: Int64, identity: Params,
                                      randField: UInt32) -> HGBytes {
        func val(_ k: String) -> String {
            let v = param(identity, k); return v.isEmpty ? "!notset!" : v
        }
        let storage: Float = 229.36, memory: Float = 11.18
        let install: Int64 = 1795440816000 - 5 * 24 * 3600 * 1000
        var block = Proto()
        block.sint(1, 1); block.text(3, "8662"); block.text(4, deviceId)
        block.text(5, "!notset!"); block.text(6, "!noperm!")
        block.sint(7, -888888); block.sint(8, -888888)
        block.sint(9, 2); block.sint(10, -888888)
        block.text(11, "!notset!")
        block.text(12, "Asia/Shanghai,8"); block.text(13, "zh_CN")
        block.sint(14, 8)
        block.f32(16, storage); block.f32(17, storage * 0.5)
        block.f32(18, memory); block.f32(19, 0.8)
        block.f32(20, storage * 2); block.f32(21, storage)
        block.text(22, val("os_version"))
        block.sint(23, 60); block.sint(24, 10)
        block.sint(25, install); block.sint(26, launchMillis + 540)
        block.sint(27, install)
        block.sint(28, Int64(ts) * 1000 + Int64(randField % 1000))
        block.sint(29, 1)
        block.text(30, val("device_type")); block.text(31, val("device_brand"))
        block.text(32, "!notset!"); block.text(33, "!notset!")
        block.text(34, "!notset!"); block.text(35, val("device_brand"))
        block.text(36, "!notset!"); block.sint(38, 3)
        block.sint(40, launchMillis)
        var p = Proto()
        p.sint(1, max(1, Int64(ts) - launchMillis / 1000))
        p.text(6, "v04.10.03.04-bugfix"); p.sint(7, 4321)
        p.text(8, "xiaomi_8662_64")
        p.bytes(12, block.done())
        p.empty(13); p.text(14, val("version_name")); p.sint(15, 1234)
        p.sint(18, Int64(ts) + 766353820)
        p.sint(19, Int64(ts) + 16)
        p.sint(20, Int64(ts) - 1072050540)
        return p.done()
    }

    private static func openEmulatorDevice(deviceId: String,
                                           launchMillis: Int64) -> HGBytes {
        var p = Proto()
        p.sint(1, 1); p.text(3, "8662"); p.text(4, deviceId)
        for tag in 5...40 {
            if tag == 5 || tag == 6 || (11...13).contains(tag) || tag == 15
                || tag == 22 || (30...37).contains(tag) {
                p.text(tag, "!notset!")
            } else if (7...10).contains(tag) || tag == 14
                || (23...25).contains(tag) || tag == 27 || tag == 29 || tag == 38 {
                p.sint(tag, -999999)
            } else if (16...21).contains(tag) {
                p.f32(tag, -999999)
            } else if tag == 26 || tag == 28 || tag == 40 {
                p.sint(tag, launchMillis)
            }
        }
        return p.done()
    }
    private static func openEmulatorEnv(ts: Int32, deviceId: String,
                                        launchMillis: Int64) -> HGBytes {
        var p = Proto()
        p.text(6, "v04.10.03.04-bugfix"); p.sint(7, 4321)
        p.text(8, "xiaomi_8662_64")
        p.bytes(12, openEmulatorDevice(deviceId: deviceId,
                                       launchMillis: launchMillis))
        p.empty(13); p.text(14, "!notset!"); p.sint(15, 1234)
        p.sint(18, Int64(ts) + 766353820)
        p.sint(19, Int64(ts) + 16)
        p.sint(20, Int64(ts) - 1072050540)
        return p.done()
    }

    static func medusa(url: String, body: HGBytes?, ts: Int32, identity: Params,
                       nonce: UInt32, randField: UInt32, packedRand: UInt32,
                       processNonce: String, processStarted: Int64,
                       layout: Int) -> String {
        let ohg = layout == layoutOpenEmulator
        let magicBytes = magic
        let key = signKey
        let licenseText = license
        let flags = ohg ? ohgFlags : veyraFlags
        let query = url.components(separatedBy: "?").dropFirst()
            .joined(separator: "?")
        let queryHash = sm3(Array(query.utf8))
        let bodyHash = body == nil ? HGBytes(repeating: 0, count: 16) : hgMD5(body!)
        let digest = ohg
            ? openDigest(querySm3: queryHash, bodyMd5: bodyHash, ts: ts)
            : hashF13(query: queryHash, body: bodyHash, ts: ts)
        let version = param(identity, "version_name")
        let deviceId = param(identity, "device_id")
        let deviceType = param(identity, "device_type")
        let osVersion = param(identity, "os_version")
        let channel = param(identity, "channel")
        var brand = param(identity, "device_brand")
        if brand.isEmpty { brand = "HONOR" }
        let deviceToken = "A" + processNonce
        let envLaunch = Int64(100 + Int(nonce % 21))
        let envPid = Int64(10001 + Int(packedRand % 2000))

        var deviceInfo = Proto()
        deviceInfo.sint(1, 1); deviceInfo.sint(2, 2)
        deviceInfo.text(3, "8662"); deviceInfo.text(4, deviceId)
        deviceInfo.text(5, deviceToken); deviceInfo.text(6, "!noperm!")
        deviceInfo.sint(7, -888888); deviceInfo.sint(8, -888888)
        deviceInfo.sint(9, 3); deviceInfo.sint(10, -888888)
        deviceInfo.text(11, "!notset!")
        deviceInfo.text(12, "Asia/Shanghai,8"); deviceInfo.text(13, "zh_CN")
        deviceInfo.sint(14, 4)
        for tag in 16...21 { deviceInfo.f32(tag, 0) }
        deviceInfo.text(22, osVersion)
        deviceInfo.sint(23, 41); deviceInfo.sint(24, 36)
        deviceInfo.sint(25, processStarted)
        deviceInfo.sint(26, processStarted)
        deviceInfo.sint(27, processStarted)
        deviceInfo.sint(28, Int64(Date().timeIntervalSince1970 * 1000))
        deviceInfo.sint(29, -1)
        deviceInfo.text(30, deviceType); deviceInfo.text(31, brand)
        deviceInfo.text(32, deviceType); deviceInfo.text(33, deviceType)
        deviceInfo.text(34, brand); deviceInfo.text(35, brand)
        deviceInfo.text(36, brand); deviceInfo.sint(38, 31)

        let env: HGBytes
        if ohg {
            env = openDeviceEnv(ts: ts, deviceId: deviceId,
                                launchMillis: processStarted,
                                identity: identity, randField: randField)
        } else {
            var e = Proto()
            e.sint(1, envLaunch); e.sint(2, 247235599); e.sint(3, 247235596)
            e.sint(5, 7)
            e.text(6, "v04.10.03.04-bugfix"); e.sint(7, envPid)
            e.text(8, channel)
            e.bytes(12, deviceInfo.done())
            var inner = Proto()
            inner.sint(1, Int64(ts)); inner.sint(2, -2); inner.sint(4, 200)
            e.bytes(13, inner.done())
            e.text(14, version)
            env = e.done()
        }
        var counters = Proto()
        if ohg {
            counters.sint(1, nextMedusaCount()); counters.sint(2, 5)
            counters.sint(3, 694367); counters.sint(5, 694367)
        } else {
            counters.sint(1, 305); counters.sint(2, 4)
            counters.sint(3, 694367); counters.sint(5, 1621072674)
        }
        var message = Proto()
        message.bytes(1, magicBytes)
        message.sint(2, 5)
        message.sint(3, Int64(randField))
        message.text(4, "8662"); message.text(5, deviceId)
        message.text(6, licenseText)
        message.text(7, version)
        message.text(8, "v04.10.03-ml-android")
        message.sint(9, 0x040a0300)
        message.bytes(10, flags)
        message.sint(12, Int64(ts))
        message.bytes(13, digest)
        message.bytes(14, Array(queryHash[0..<6]))
        message.bytes(15, counters.done())
        message.text(16, ohg ? "" : deviceToken)
        message.sint(17, Int64(ts))
        message.text(20, "none")
        message.sint(21, ohg ? ohgStatus : 312)
        message.bytes(23, env)
        message.text(24, ohg ? ohgJSON : veyraJSON)

        let keyHash = sm3(key + hgLE32(nonce) + key)
        let high = (nonce >> 16) & 255
        let mixed = ((high << 11) | (nonce >> 24)) ^ (high >> 5) ^ high
        let seed = hgLE32(~mixed)
        var transformed = Array((flags + xmxor(data: message.done(),
                                               key: keyHash)).reversed())
        for i in 0..<transformed.count {
            transformed[i] ^= seed[(~i) & 3]
        }
        let check: UInt32 = 0x18000001
            | (UInt32(queryHash[0] & 63) << 14)
            | (UInt32(digest[0] & 63) << 8)
        let packed: HGBytes = [0xca] + hgLE32(packedRand) + hgLE32(check)
            + transformed
            + [UInt8((nonce >> 16) & 255), UInt8((nonce >> 24) & 255)]
        let cipherKey = hgMD5(Array(key[0..<16]))
        let cipherIv = hgMD5(Array(key[16..<32]))
        let encrypted = Cipher(key: cipherKey, ts: ts)
            .encrypt(source: packed, iv: cipherIv)
        var prefix = hgLE32(5) + magicBytes
        let tsBytes = hgLE32(UInt32(bitPattern: ts))
        for i in 0..<prefix.count { prefix[i] ^= tsBytes[i & 3] }
        let out = prefix
            + [UInt8(nonce & 255), UInt8((nonce >> 8) & 255), 0, 1]
            + encrypted
        return Data(out).base64EncodedString()
    }

    // MARK: gorgon（非播放接口签名）
    static func gorgon(query: String, body: HGBytes?, ts: Int32,
                       random: Int) -> String {
        let queryDigest = hgMD5(Array(query.utf8))
        let bodyDigest = body == nil ? HGBytes(repeating: 0, count: 16) : hgMD5(body!)
        var input = HGBytes(repeating: 0, count: 20)
        input.replaceSubrange(0..<4, with: queryDigest[0..<4])
        input.replaceSubrange(4..<8, with: bodyDigest[0..<4])
        input.replaceSubrange(12..<16, with: hgLE32(67503104))
        input.replaceSubrange(16..<20, with: hgBE32(UInt32(bitPattern: ts)))
        let key = [0x4a, 0x40, 0x16, (random >> 8) & 255,
                   0x47, 0x6c, 1, random & 255]
        var state = Array(0..<256)
        var j = 0
        for i in 0..<256 {
            j = (j + state[i] + key[i % 8]) & 255
            state.swapAt(i, j)
        }
        j = 0
        var out = HGBytes(repeating: 0, count: input.count)
        for n in 0..<input.count {
            let i = n + 1
            j = (j + state[i]) & 255
            let y = state[j & 255]
            state[i] = y
            out[n] = input[n] ^ UInt8(state[(y + y) & 255] & 255)
        }
        func reverse8(_ v: UInt8) -> UInt8 {
            var r: UInt8 = 0
            var x = v
            for _ in 0..<8 {
                r = (r << 1) | (x & 1)
                x >>= 1
            }
            return r
        }
        for i in 0..<out.count {
            let value = ((out[i] >> 4) | (out[i] << 4)) & 255
            let next = out[i + 1 < out.count ? i + 1 : 0]
            out[i] = ~(reverse8(next ^ value) ^ 20)
        }
        return "8404"
            + hgHexText([UInt8(random & 255), UInt8((random >> 8) & 255),
                         0x40, 1])
            + hgHexText(out)
    }

    // MARK: query 编码 / 签名入口
    /// Java URLEncoder.encode 后 +→%20、%7E→~ 的等价实现。
    static func encode(_ value: String) -> String {
        var out = ""
        for byte in Array(value.utf8) {
            let c = byte
            if (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
                || (c >= 0x30 && c <= 0x39)
                || c == 0x2d || c == 0x2e || c == 0x2a || c == 0x5f
                || c == 0x7e {
                out.append(Character(UnicodeScalar(c)))
            } else if c == 0x20 {
                out += "%20"
            } else {
                out += String(format: "%%%02X", c)
            }
        }
        return out
    }
    static func encodeQuery(_ values: Params) -> String {
        values.map { encode($0.0) + "=" + encode($0.1) }.joined(separator: "&")
    }

    struct Signed {
        var url: String
        var headers: [(String, String)]
    }

    /// 读接口全套签名（详情/搜索/相关同族）。rand 可注入以便离线对拍。
    static func sign(base: String, values: Params, body: HGBytes?,
                     nowMs: Int64,
                     rand: () -> UInt32 = hgRandom32) -> Signed? {
        let ts = Int32(nowMs / 1000)
        for offset in 0...127 {
            let ticket = nowMs + Int64(offset)
            var all = values
            setParam(&all, "ts", String(ts))
            setParam(&all, "_rticket", String(ticket))
            let query = encodeQuery(all)
            if branch(query: query, body: body, ts: ts) != 0 { continue }
            let url = base + "?" + query
            var headers: [(String, String)] = [
                ("User-Agent", appUA),
                ("Accept", "application/json; charset=utf-8,application/x-protobuf"),
                ("x-ss-req-ticket", String(ticket)),
                ("x-tt-request-tag", "t=0;n=0"),
                ("passport-sdk-version", "50561"),
                ("sdk-version", "2"),
                ("x-xs-from-web", "0"),
                ("x-khronos", String(ts)),
                ("x-ladon", Data(hgBE32(UInt32(bitPattern: ts)))
                    .base64EncodedString()),
                ("x-argus", Data(hgLE32(UInt32(bitPattern: ts)))
                    .base64EncodedString()),
                ("x-gorgon", gorgon(query: query, body: body, ts: ts,
                                    random: Int(rand() & 0xffff))),
                ("x-helios", helios(ts: ts, random: rand())),
                ("x-medusa", medusa(url: url, body: body, ts: ts,
                                    identity: device, nonce: rand(),
                                    randField: rand(), packedRand: rand(),
                                    processNonce: processNonce,
                                    processStarted: processStarted,
                                    layout: layoutVeyra)),
                ("x-tt-dt", "")]
            if let body {
                headers.append(("Content-Type",
                                "application/json; charset=UTF-8"))
                headers.append(("x-vc-bdturing-sdk-version", "3.7.2.cn"))
                headers.append(("x-ss-stub",
                                hgHexText(hgMD5(body)).uppercased()))
            }
            return Signed(url: url, headers: headers)
        }
        return nil
    }

    /// 播放签名（模拟器布局默认；详情第二轮也用它）。
    static func signPlayback(base: String, values: Params, body: HGBytes?,
                             nowMs: Int64, layout: Int = layoutOpenEmulator,
                             rand: () -> UInt32 = hgRandom32) -> Signed? {
        let ts = Int32(nowMs / 1000)
        let chosenLayout = layout == layoutVeyra ? layoutVeyra : layoutOpenEmulator
        for offset in 0...1023 {
            let ticket = nowMs + Int64(offset)
            var all = values
            setParam(&all, "_rticket", String(ticket))
            let query = encodeQuery(all)
            if chosenLayout == layoutOpenEmulator {
                if !openDigestSupported(query: query, body: body, ts: ts) {
                    continue
                }
            } else if branch(query: query, body: body, ts: ts) != 0 {
                continue
            }
            let url = base + "?" + query
            let headers: [(String, String)] = [
                ("x-khronos", String(ts)),
                ("x-helios", helios(ts: ts, random: rand(), license: license)),
                ("x-medusa", medusa(url: url, body: body, ts: ts,
                                    identity: all, nonce: rand(),
                                    randField: rand(), packedRand: rand(),
                                    processNonce: processNonce,
                                    processStarted: processStarted,
                                    layout: chosenLayout))]
            return Signed(url: url, headers: headers)
        }
        return nil
    }
}

// MARK: - 本地直连（身份 / 详情 / 取流）

struct HGDevice {
    var deviceId: String
    var iid: String
    var cdid: String
}

struct HGDetail {
    var title: String = ""
    var cover: String = ""
    var intro: String = ""
    var label: String = ""
    var episodeCnt: Int = 0
    var vids: [String] = []
    var titles: [String] = []
    var album: Bool = false
}

struct HGStream {
    var url: String
    var key: HGBytes?
    var quality: String
    var vid: String
}

enum HongguoLocal {
    static let hosts = [
        "https://api5-normal-sinfonlinea.fqnovel.com",
        "https://api5-normal-sinfonlineb.fqnovel.com",
        "https://api5-normal-sinfonlinec.fqnovel.com"]
    private static let playerPath = "/novel/player/multi_video_model/player/v1"
    private static let playerPathV5 = "/novel/player/multi_video_model/v1/"
    private static let playerPathFlat = "/novel/player/multi_video_model/player/v1/"
    private static let tabPath = "/reading/bookapi/video_tab/multi_video_model/v1/"
    private static let detailPath = "/novel/player/video_detail/v1/"
    private static let albumPath = "/novel/player/album_detail/v1/"
    private static let playbackUA = "com.phoenix.read/74532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"
    private static let tabUA = "com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"
    private static let detailUA = "com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)"
    /// 注册 UA 照抄安卓 REGISTER_UA：72232 且无 Cronet 尾巴。
    private static let registerUA = "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"
    private static let versionName = "7.4.5.32"
    private static let modelLevel = 4
    private static let playerLevel = 1
    private static let identityTTLms: Double = 7 * 24 * 3600 * 1000

    /// 最近一次详情/取流实际走的路径（无签名回退判定读它）。
    static var lastMode = "未请求"
    /// 最近一次 httpText 结果（状态码/字节/错误）。
    static var lastHTTP = "未请求"

    private static var cachedDevice: HGDevice? = nil
    private static var cachedAt: Double = 0
    private static var consecutiveEmpty = 0
    // 题材标签内存缓存 10 分钟（安卓 HongguoRandomFeed TAGS_TTL 同口径）：
    // 刷剧每次进都重拉两页官网是准备慢的一截，缓存后只剩池页请求。
    private static var genreTagsCache: [CategoryTag] = []
    private static var genreTagsAt: Double = 0
    private static var primaryEmptyAt: Double = 0
    private static var lastAllEmptyAt: Double = 0
    private static var identityInFlight: Task<HGDevice?, Never>? = nil
    private static var detailInFlight: [String: Task<HGDetail?, Never>] = [:]
    private static var identityFlightSeq = 0
    private static let lock = NSLock()
    // 成功详情内存缓存（安卓 HongguoRepository.details LruCache 32：
    // 只缓存有分集的详情，同剧重进不再重复打上游）。
    private static var detailCache: [String: HGDetail] = [:]
    private static var detailCacheOrder: [String] = []
    private static var requestCount = 0
    private static var detailRequestCount = 0
    /// ephemeral 无 cookie 会话：安卓 OkHttp 默认无 cookie jar、无缓存；
    /// URLSession.shared 会带官网/后端残留 cookie 与缓存，本地链不用。
    private static let httpSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        return URLSession(configuration: cfg)
    }()

    private static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }
    private static func isNumericId(_ s: String) -> Bool {
        !s.isEmpty && s.count <= 30 && s.allSatisfy { $0.isNumber }
            && s.contains(where: { $0 != "0" })
    }

    // MARK: 身份（落盘复用 7 天）
    private static func loadIdentity() -> HGDevice? {
        let d = UserDefaults.standard
        let deviceId = d.string(forKey: "hongguoDeviceId") ?? ""
        let iid = d.string(forKey: "hongguoIid") ?? ""
        let cdid = d.string(forKey: "hongguoCdid") ?? ""
        let savedAt = d.double(forKey: "hongguoIdentitySavedAt")
        // 旧版明文注册的 cdid 是 32 位大写 hex，与安卓 UUID 形态不一致，
        // 身份画像对不上正是风控判的点：作废旧身份，按 ttEncrypt 重注册一次。
        guard isNumericId(deviceId), isNumericId(iid), cdid.contains("-"),
              Date().timeIntervalSince1970 * 1000 - savedAt < identityTTLms
        else { return nil }
        cachedAt = savedAt
        return HGDevice(deviceId: deviceId, iid: iid, cdid: cdid)
    }
    private static func persist(_ device: HGDevice) {
        cachedDevice = device
        cachedAt = Date().timeIntervalSince1970 * 1000
        let d = UserDefaults.standard
        d.set(device.deviceId, forKey: "hongguoDeviceId")
        d.set(device.iid, forKey: "hongguoIid")
        d.set(device.cdid, forKey: "hongguoCdid")
        d.set(cachedAt, forKey: "hongguoIdentitySavedAt")
    }
    /// 身份被上游判死时清掉落盘，下一次重新注册（安卓 dropIdentityForRetry）。
    static func dropIdentity() {
        lock.lock(); defer { lock.unlock() }
        cachedDevice = nil
        cachedAt = 0
        let d = UserDefaults.standard
        // veyra.detailCooldownUntil 是 288 自创冷却的落盘残留，一并清掉。
        for key in ["hongguoDeviceId", "hongguoIid", "hongguoCdid",
                    "hongguoIdentitySavedAt", "veyra.detailCooldownUntil"] {
            d.removeObject(forKey: key)
        }
    }

    /// 现用身份：缓存/落盘未过期直接用，否则注册一台并落盘。
    /// 单飞：并发冷启动只注册一台（安卓 identity() synchronized 同口径），
    /// 各注册一台立刻取址正是安卓注释警告的判死形态。
    /// 注册失败返回 nil 明确报错，绝不造随机身份（随机身份播放接口 200+0B）。
    static func identity() async -> HGDevice? {
        // 安卓口径：身份只在三处丢——详情签名轮失败（HongguoAppApi.post
        // 每轮 dropIdentity 换新重试）、取流连续三轮全空、7 天到期。
        // 无一次性重置、无提前养身份：目录/首页不注册，第一次真正需要
        // 签名（搜索/详情/取流）时才现注册并落盘（HongguoDirect.identity）。
        lock.lock()
        if let cached = cachedDevice,
           Date().timeIntervalSince1970 * 1000 - cachedAt < identityTTLms {
            lock.unlock()
            return cached
        }
        if let loaded = loadIdentity() {
            cachedDevice = loaded
            lock.unlock()
            return loaded
        }
        if let inFlight = identityInFlight {
            lock.unlock()
            return await inFlight.value
        }
        let task = Task<HGDevice?, Never> {
            guard let registered = await registerDevice() else { return nil }
            lock.lock(); persist(registered); lock.unlock()
            return registered
        }
        identityFlightSeq += 1
        let seq = identityFlightSeq
        identityInFlight = task
        lock.unlock()
        let result = await task.value
        lock.lock()
        if identityFlightSeq == seq { identityInFlight = nil }
        lock.unlock()
        return result
    }

    /// 注册匿名设备：照抄安卓 HongguoDirect.register —— log5-applog-lf
    /// 端点 + ttEncrypt 加密报文 + 73932 header 全字段 + UUID cdid +
    /// 注册后 app_alert_check 激活。旧版抄的是桌面明文 JSON 注册
    /// （log.snssdk/73532/32 位 hex cdid/无激活），身份画像与播放
    /// query（74532）对不上，正是风控判的点、关后端播不了的第一嫌疑。
    private static func registerDevice() async -> HGDevice? {
        let now = nowMs()
        let cdid = UUID().uuidString.lowercased()
        guard let body = buildRegisterBody(now: now, cdid: cdid) else {
            return nil
        }
        let url = "https://log5-applog-lf.fqnovel.com/service/2/device_register/"
            + "?tt_data=a&cronet_version=8d40f833_2026-03-03"
            + "&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1"
        let headers: [(String, String)] = [
            ("User-Agent", registerUA),
            ("Accept", "application/json"),
            ("Content-Type", "application/octet-stream;tt-data=a"),
            ("log-encode-type", "gzip"),
            ("x-ss-dp", "8662"),
            ("x-ss-req-ticket", String(now)),
            ("x-vc-bdturing-sdk-version", "4.0.3.cn"),
            ("lc", "101"),
            ("sdk-version", "2"),
            ("passport-sdk-version", "5051452"),
            ("x-neptune", "-8|50:51:59:30:40:47:49:39"),
            ("x-ss-stub", hgHexText(hgMD5(body)).uppercased())]
        guard let text = await httpText(url: url, method: "POST",
                                        headers: headers,
                                        body: Data(body), timeout: 16)
        else {
            return nil
        }
        // 19 位 id 超 Double 精度，用正则从原文提取，绝不经 NSNumber。
        // 安卓 responseId：device_id_str 优先、拒全零。
        func extract(_ names: [String]) -> String {
            for name in names {
                let pattern = "\"\(name)\"\\s*:\\s*\"?([0-9]{1,32})\"?"
                if let re = try? NSRegularExpression(pattern: pattern),
                   let m = re.firstMatch(
                       in: text,
                       range: NSRange(text.startIndex..., in: text)),
                   let r = Range(m.range(at: 1), in: text) {
                    let v = String(text[r])
                    if isNumericId(v) { return v }
                }
            }
            return ""
        }
        let deviceId = extract(["device_id_str", "device_id"])
        let iid = extract(["install_id_str", "install_id"])
        guard !deviceId.isEmpty, !iid.isEmpty else {
            return nil
        }
        let device = HGDevice(deviceId: deviceId, iid: iid, cdid: cdid)
        await activate(device)
        return device
    }

    /// 注册完补一次 app_alert_check（安卓 activate 同参数，2 秒预算、
    /// 失败静默）：让设备走完一次激活，别注册完直奔 player 接口。
    private static func activate(_ device: HGDevice) async {
        let now = nowMs()
        let pairs: [(String, String)] = [
            ("tt_data", "a"), ("os_api", "29"),
            ("device_type", "PGT-AN10"), ("ssmix", "a"),
            ("manifest_version_code", "73932"), ("dpi", "520"),
            ("version_name", versionName), ("ts", String(now / 1000)),
            ("cpu_support64", "true"), ("app_type", "normal"),
            ("appTheme", "light"), ("ac", "wifi"),
            ("host_abi", "arm64-v8a"), ("update_version_code", "73932"),
            ("channel", "update_64"), ("_rticket", String(now)),
            ("device_platform", "android"), ("version_code", "73932"),
            ("cdid", device.cdid), ("os", "android"),
            ("is_android_pad", "0"), ("package", "com.phoenix.read"),
            ("resolution", "1280*2772"), ("os_version", "12"),
            ("language", "zh"), ("device_brand", "Redmi"),
            ("need_personal_recommend", "1"), ("aid", "8662"),
            ("minor_status", "0"), ("app_name", "novel"),
            ("mcc_mnc", "46000"), ("device_id", device.deviceId),
            ("iid", device.iid)]
        let query = pairs.map { "\($0.0)=\($0.1)" }.joined(separator: "&")
        _ = await httpText(
            url: "https://ichannel.snssdk.com/service/2/app_alert_check/?"
                + query,
            method: "GET",
            headers: [("content-type", "application/octet-stream;tt-data=a"),
                      ("log-encode-type", "gzip"),
                      ("x-ss-req-ticket", String(now)),
                      ("sdk-version", "2"),
                      ("passport-sdk-version", "73932"),
                      ("user-agent", registerUA)],
            body: nil, timeout: 2)
    }

    /// ttEncrypt 注册报文（安卓 buildRegisterBody 逐字段照抄）：
    /// gzip(JSON) 前拼 SHA512、AES-CBC（KDF 同盐）、头 746305100000+random32。
    private static func buildRegisterBody(now: Int64, cdid: String)
        -> HGBytes? {
        let header: [String: Any] = [
            "display_name": "红果免费短剧",
            "update_version_code": 73932, "manifest_version_code": 73932,
            "app_version_minor": "7.3.9.32", "aid": 8662,
            "channel": "update_64", "package": "com.phoenix.read",
            "app_version": "7.3.9.32", "version_code": 73932,
            "sdk_version": "3.7.0-rc.34-fanqie-xiaoshuo",
            "sdk_target_version": 29, "git_hash": "3a88f4e",
            "os": "Android", "os_version": "16", "os_api": 36,
            "device_model": "25053RT47C", "device_brand": "Redmi",
            "device_manufacturer": "Redmi", "cpu_abi": "arm64-v8a",
            "release_build": "b5e187f", "density_dpi": 520,
            "display_density": "mdpi", "resolution": "1280x2772",
            "language": "zh", "timezone": 8, "access": "wifi",
            "not_request_sender": 0, "carrier": "CHINA MOBILE",
            "mcc_mnc": "46000", "rom": "eng.root.20231116.160340",
            "rom_version": "W528JS release-keys", "cdid": cdid,
            "sig_hash": "56a962410c494bbaf0b58dba20cae56f",
            "openudid": hgHexText((0..<8).map { _ in
                UInt8(hgRandom32() & 255) }),
            "clientudid": UUID().uuidString.lowercased(),
            "ipv6_list": [Any](), "region": "CN",
            "tz_name": "Asia/Shanghai", "tz_offset": 28800,
            "sim_region": "cn", "sim_serial_number": [Any](),
            "oaid_may_support": false,
            "req_id": UUID().uuidString.lowercased(),
            "device_platform": "android",
            "custom": ["account_region_src": "fallback",
                       "account_region": "cn", "host_bit": 64,
                       "dragon_device_type": "phone"],
            "pre_installed_channel": "", "apk_first_install_time": now,
            "is_system_app": 0, "sdk_flavor": "china", "guest_mode": 0]
        let payload: [String: Any] = ["magic_tag": "ss_app_log",
                                      "header": header, "_gen_time": now]
        guard let json = try? JSONSerialization.data(
            withJSONObject: payload) else { return nil }
        let compressed = gzip(Array(json))
        let random: HGBytes = (0..<32).map { _ in UInt8(hgRandom32() & 255) }
        let salt = hgHex(
            "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524"
            + "f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58")
        let derived = hgSHA512(hgSHA512(random) + salt)
        var plain = hgSHA512(compressed) + compressed
        let pad = 16 - plain.count % 16
        plain.append(contentsOf: HGBytes(repeating: UInt8(pad), count: pad))
        let sealed = HGAES.cbcEncrypt(key: Array(derived[0..<16]),
                                      iv: Array(derived[16..<32]),
                                      data: plain)
        return hgHex("746305100000") + random + sealed
    }

    /// 真 gzip（Compression 框架 raw deflate + gzip 头尾），安卓
    /// GZIPOutputStream 同形态；stored 块指纹与真客户端不同。
    static func gzip(_ data: HGBytes) -> HGBytes {
        var out: HGBytes = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]
        let capacity = data.count + 64
        var buffer = HGBytes(repeating: 0, count: capacity)
        let written = data.withUnsafeBufferPointer { src in
            buffer.withUnsafeMutableBufferPointer { dst in
                compression_encode_buffer(
                    dst.baseAddress!, capacity,
                    src.baseAddress!, data.count, nil, COMPRESSION_ZLIB)
            }
        }
        if written > 0 {
            out.append(contentsOf: buffer[0..<written])
        } else {
            // 压缩失败退回 stored 块（合法 gzip，上游照常解）。
            return gzipStored(data)
        }
        out.append(contentsOf: hgLE32(crc32(data)))
        out.append(contentsOf: hgLE32(UInt32(data.count)))
        return out
    }

    /// Go url.QueryEscape：字母数字 -_.~ 保留，空格→+，其余 %XX 大写。
    static func goEscape(_ s: String) -> String {
        var out = ""
        for byte in Array(s.utf8) {
            let c = byte
            if (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
                || (c >= 0x30 && c <= 0x39)
                || c == 0x2d || c == 0x5f || c == 0x2e || c == 0x7e {
                out.append(Character(UnicodeScalar(c)))
            } else if c == 0x20 {
                out += "+"
            } else {
                out += String(format: "%%%02X", c)
            }
        }
        return out
    }

    // MARK: HTTP
    /// 一次请求的原始结果。安卓两套语义要分清：
    /// HongguoAppApi.send 非 2xx/空正文一律 null（换域名）；
    /// HongguoDirect.execute 空正文原样返回 ""（parse 回 null 换层），
    /// 非 2xx/网络错误抛 IOException（fetchModel 换 b 域、fetch 本轮作废）。
    struct HTTPResult {
        var text: String? = nil
        /// 2xx 但正文为空（风控形态 200+0B）。
        var emptyBody = false
        /// 非 2xx / 网络错误 / URL 无效。
        var failed = false
    }
    private static func httpFetch(url: String, method: String,
                                  headers: [(String, String)],
                                  body: Data?,
                                  timeout: TimeInterval) async -> HTTPResult {
        guard let u = URL(string: url) else {
            lock.lock(); lastHTTP = "URL无效"; lock.unlock()
            return HTTPResult(failed: true)
        }
        var req = URLRequest(url: u, timeoutInterval: timeout)
        req.httpMethod = method
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        req.httpBody = body
        lock.lock(); requestCount += 1; lock.unlock()
        // 不手动设 Accept-Encoding，URLSession 才会自动解 gzip；
        // 不自动补 Accept-Language 等头：安卓 OkHttp 发什么这里发什么，
        // 调用方显式给的（如 video_tab）才带。
        do {
            let (data, resp) = try await httpSession.data(for: req)
            let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
            lock.lock(); lastHTTP = "HTTP\(status) \(data.count)B"; lock.unlock()
            // 响应上限：官网页/接口异常大包不全量进内存（冷启动 6 路并发防 OOM）
            guard data.count <= 16 * 1024 * 1024 else {
                return HTTPResult(failed: true)
            }
            guard status >= 200, status < 300 else {
                return HTTPResult(failed: true)
            }
            if data.isEmpty { return HTTPResult(emptyBody: true) }
            return HTTPResult(text: String(data: data, encoding: .utf8))
        } catch {
            lock.lock(); lastHTTP = "网络错误 \((error as NSError).code)"; lock.unlock()
            return HTTPResult(failed: true)
        }
    }
    /// 发请求返回正文；非 2xx / 空正文返回 nil（安卓 send 同口径）。
    private static func httpText(url: String, method: String,
                                 headers: [(String, String)],
                                 body: Data?,
                                 timeout: TimeInterval) async -> String? {
        await httpFetch(url: url, method: method, headers: headers,
                        body: body, timeout: timeout).text
    }
    private static func parseJSON(_ text: String?) -> [String: Any]? {
        guard let text, let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data),
              let dict = obj as? [String: Any] else { return nil }
        return dict
    }
    /// JSON 值转 id 字符串：字符串原样，数字走 NSNumber（vid 在响应里是字符串，
    /// 数字形态只作兜底；19 位数字经 Double 会丢精度，故优先字符串字段）。
    private static func idString(_ value: Any?) -> String {
        if let s = value as? String { return s }
        if let n = value as? NSNumber { return n.stringValue }
        return ""
    }

    /// gzip 封装（stored 块）：Foundation 无 gzip 压缩，播放正文只有几百字节，
    /// stored 块是合法 gzip，上游照常解压；签名/stub 按封装后的字节算，与安卓一致。
    static func gzipStored(_ data: HGBytes) -> HGBytes {
        var out: HGBytes = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]
        var at = 0
        repeat {
            let take = min(65535, data.count - at)
            let last = at + take >= data.count
            out.append(last ? 1 : 0)
            out.append(UInt8(take & 255))
            out.append(UInt8((take >> 8) & 255))
            let nlen = ~take & 0xffff
            out.append(UInt8(nlen & 255))
            out.append(UInt8((nlen >> 8) & 255))
            out.append(contentsOf: data[at..<(at + take)])
            at += take
        } while at < data.count
        out.append(contentsOf: hgLE32(crc32(data)))
        out.append(contentsOf: hgLE32(UInt32(data.count)))
        return out
    }
    private static func crc32(_ data: HGBytes) -> UInt32 {
        var crc: UInt32 = 0xffffffff
        for byte in data {
            crc ^= UInt32(byte)
            for _ in 0..<8 {
                crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xedb88320 : crc >> 1
            }
        }
        return crc ^ 0xffffffff
    }

    // MARK: 参数集
    private static func detailValues(_ device: HGDevice) -> HongguoV5.Params {
        var values = HongguoV5.device
        for key in ["version_code", "manifest_version_code",
                    "update_version_code", "pv_player"] {
            HongguoV5.setParam(&values, key, "72232")
        }
        HongguoV5.setParam(&values, "version_name", "7.2.2.32")
        HongguoV5.setParam(&values, "iid", device.iid)
        HongguoV5.setParam(&values, "device_id", device.deviceId)
        return values
    }
    private static func playerQuery(_ device: HGDevice,
                                    now: Int64) -> HongguoV5.Params {
        [("device_platform", "android"), ("os", "android"), ("ssmix", "a"),
         ("_rticket", String(now)), ("cdid", device.cdid),
         ("channel", "update_64"), ("aid", "8662"),
         ("app_name", "novelread"), ("version_code", "74532"),
         ("version_name", versionName), ("manifest_version_code", "74532"),
         ("update_version_code", "74532"), ("resolution", "1280*2772"),
         ("dpi", "520"), ("device_type", "25053RT47C"),
         ("device_brand", "Redmi"), ("language", "zh"), ("os_api", "36"),
         ("os_version", "16"), ("ac", "wifi"), ("host_abi", "arm64-v8a"),
         ("dragon_device_type", "phone"), ("pv_player", "74532"),
         ("compliance_status", "0"), ("need_personal_recommend", "1"),
         ("player_so_load", "1"), ("is_android_pad_screen", "0"),
         ("iid", device.iid), ("device_id", device.deviceId)]
    }
    private static func tabQuery(_ device: HGDevice, vid: String,
                                 now: Int64) -> HongguoV5.Params {
        [("aid", "8662"), ("app_name", "novelread"),
         ("version_code", "74532"), ("version_name", versionName),
         ("channel", "update_64"), ("device_platform", "android"),
         ("device_type", "25053RT47C"), ("device_brand", "Redmi"),
         ("os_version", "16"), ("os_api", "36"),
         ("update_version_code", "74532"), ("iid", device.iid),
         ("cdid", device.cdid), ("device_id", device.deviceId),
         ("video_id", vid), ("video_id_type", "0"),
         ("device_level", String(playerLevel)),
         ("need_all_video_definition", "1"), ("need_mp4_align", "0"),
         ("use_os_player", "0"), ("video_platform", "1024"),
         ("source", "0"), ("from_video_id", ""),
         ("_rticket", String(now))]
    }
}

extension HongguoLocal {
    // MARK: 详情分集（video_detail / album_detail）
    /// 本地详情，逐段照安卓 HongguoRepository.detailFromApp +
    /// HongguoAppApi.fetch/album/post，不自创策略：
    ///   1) video_detail 签名轮（post）：sign 三域名 a→b→c、再
    ///      signPlayback 三域名，首个非空 JSON 即停（110001 这类
    ///      错误 JSON 也停，不连发其余域名/轮次）；data.video_data
    ///      在即成功。失败（无正文/无 video_data）dropIdentity
    ///      换一台新身份整轮重试，共 3 次；仍失败走无签名 plain。
    ///   2) 分集为空（空壳/合集/全失败）再问 album_detail（同一
    ///      post 流程，album 路径签名有 JSON 即回、不验 video_data）。
    ///   3) album 有分集用 album（标记 album 取流分组），否则回
    ///      video_detail 的结果（可能零分集空壳）；两者都无回 nil，
    ///      API 层再问后端。
    /// 无 30 分钟冷却、无固定探针、无 18 秒预算封顶、无「详情失败
    /// 永不丢身份」——那是 282-288 自创口径，正是选集封死的来源：
    /// 身份被判（110001）时安卓当场换新身份重试，iOS 却把被判的
    /// 身份留着冷却半小时，期间选集恒空。同剧并发单飞与成功详情
    /// LRU 32 缓存是安卓 Repository 同款（details LruCache(32)，
    /// 只缓存有分集的），保留。
    static func detail(seriesId: String) async -> HGDetail? {
        guard isNumericId(seriesId) else { return nil }
        lock.lock()
        if let cached = detailCache[seriesId] {
            detailCacheOrder.removeAll { $0 == seriesId }
            detailCacheOrder.append(seriesId)
            lock.unlock()
            return cached
        }
        if let inFlight = detailInFlight[seriesId] {
            lock.unlock()
            return await inFlight.value
        }
        let task = Task<HGDetail?, Never> {
            await detailFromApp(seriesId: seriesId)
        }
        detailInFlight[seriesId] = task
        lock.unlock()
        let result = await task.value
        lock.lock()
        if detailInFlight[seriesId] == task { detailInFlight[seriesId] = nil }
        if let result, !result.vids.isEmpty {
            detailCache[seriesId] = result
            detailCacheOrder.removeAll { $0 == seriesId }
            detailCacheOrder.append(seriesId)
            while detailCacheOrder.count > 32 {
                detailCache.removeValue(
                    forKey: detailCacheOrder.removeFirst())
            }
        }
        lock.unlock()
        return result
    }

    /// 安卓 detailFromApp：video_detail 分集为空就问 album_detail，
    /// 不看 episode_cnt、不看标题——空壳（content_type 1003）与
    /// 签名全失败都走这一步，普通剧 album 回 101001 也照问，
    /// 安卓就是这么问的（post 对 album 路径有 JSON 即回，一次即停，
    /// 不连发）。album 无分集时保留 video_detail 的标题/标签空壳，
    /// 两者都拿不到才 nil。
    private static func detailFromApp(seriesId: String) async -> HGDetail? {
        let payload = Array("{\"series_id\":\"\(seriesId)\"}".utf8)
        var detail: HGDetail? = nil
        if let json = await post(path: detailPath, payload: payload) {
            detail = parseDetail(json)
        }
        if detail == nil || detail!.vids.isEmpty {
            let albumPayload = Array(
                "{\"album_id\":\"\(seriesId)\",\"need_video_detail_info\":true,"
                .appending("\"series_ids\":[],\"biz_param\":{\"video_platform\":3}}")
                .utf8)
            if let json = await post(path: albumPath, payload: albumPayload),
               let album = parseAlbum(json), !album.vids.isEmpty {
                var merged = album
                if merged.title.isEmpty { merged.title = detail?.title ?? "" }
                if merged.cover.isEmpty { merged.cover = detail?.cover ?? "" }
                if merged.intro.isEmpty { merged.intro = detail?.intro ?? "" }
                return merged
            }
        }
        // 安卓 detailFromApp：分集为空且连标题都没有回 null，
        // 由 API 层问后端/落占位，不拿空壳冒充详情。
        if let detail, detail.vids.isEmpty, detail.title.isEmpty {
            return nil
        }
        return detail
    }

    /// 安卓 HongguoAppApi.post 原样：签名轮最多 3 次，每次失败
    /// dropIdentity 换新身份（第 3 次失败也丢，plain 不用身份）；
    /// video_detail 验 data.video_data、其余路径有 JSON 即回；
    /// 3 次都失败回退无签名 plain。无间隔、无冷却（安卓 post
    /// 循环里没有 sleep）。
    private static func post(path: String,
                             payload: HGBytes) async -> [String: Any]? {
        for attempt in 0..<3 {
            let signed = await postSigned(path: path, payload: payload)
            if let signed,
               let data = signed["data"] as? [String: Any],
               data["video_data"] != nil {
                return signed
            }
            if let signed, !path.contains("video_detail") {
                return signed
            }
            dropIdentity()
        }
        return await postPlain(path: path, payload: payload)
    }

    /// 安卓 postSigned 原样：第一轮 sign 三域名 a→b→c，第二轮
    /// signPlayback 三域名；send 回非空正文且能解析成 JSON 就
    /// 立刻返回（错误 JSON 如 Code=110001 也返回，交给 post 判
    /// video_data 并换身份），空正文/非 2xx/非 JSON 才换域名。
    /// 身份每次现取 identity()（post 丢过身份后这里注册新台）。
    /// 单请求 10 秒（安卓 HongguoAppApi 默认 OkHttpClient 超时）。
    private static func postSigned(path: String,
                                   payload: HGBytes) async -> [String: Any]? {
        guard let device = await identity() else {
            lastMode = "v5 签名不可用（设备身份注册失败）"
            return nil
        }
        let values = detailValues(device)
        for host in hosts {
            guard let signed = HongguoV5.sign(base: host + path, values: values,
                                              body: payload, nowMs: nowMs())
            else { continue }
            // 第一轮原样发 sign 的头（安卓 HongguoAppApi 同口径）。
            lock.lock(); detailRequestCount += 1; lock.unlock()
            let text = await httpText(url: signed.url, method: "POST",
                                      headers: signed.headers,
                                      body: Data(payload), timeout: 10)
            if let text, let json = parseJSON(text) {
                lastMode = "v5 全套签名 · \(shortHost(host))"
                return json
            }
        }
        for host in hosts {
            guard let signed = HongguoV5.signPlayback(
                base: host + path, values: values, body: payload, nowMs: nowMs())
            else { continue }
            var headers = signed.headers
            headers.append(("User-Agent", HongguoV5.appUA))
            headers.append(("Accept", "application/json"))
            headers.append(("Content-Type", "application/json; charset=UTF-8"))
            headers.append(("x-ss-stub",
                            hgHexText(hgMD5(payload)).uppercased()))
            headers.append(("sdk-version", "2"))
            headers.append(("x-xs-from-web", "0"))
            lock.lock(); detailRequestCount += 1; lock.unlock()
            let text = await httpText(url: signed.url, method: "POST",
                                      headers: headers,
                                      body: Data(payload), timeout: 10)
            if let text, let json = parseJSON(text) {
                lastMode = "v5 模拟器布局签名 · \(shortHost(host))"
                return json
            }
        }
        lastMode = "v5 签名三域名均无正文 → 已回退无签名"
        return nil
    }

    /// 旧无签名读接口（固定设备参数），签名 3 次全空的最后兜底
    /// （安卓 postPlain：b 域、deviceParams 按键排序 Go 编码）。
    /// 有 JSON 即回，video_data/album_data 由调用方 parse 判。
    private static func postPlain(path: String,
                                  payload: HGBytes) async -> [String: Any]? {
        var params: [(String, String)] = [
            ("klink_egdi", "AAI29o4dI-eMiO73_SRSbZ_0By1v3fUSriNeu8-L951MoXhWT88pzj5B"),
            ("iid", "3788260546453235"), ("device_id", "538083340353620"),
            ("ac", "wifi"), ("channel", "oppo_8662_64"), ("aid", "8662"),
            ("app_name", "novelread"), ("version_code", "71532"),
            ("version_name", "7.1.5.32"), ("device_platform", "android"),
            ("os", "android"), ("ssmix", "a"), ("device_type", "SM-N9860"),
            ("device_brand", "Samsung"), ("language", "zh"), ("os_api", "28"),
            ("os_version", "9"), ("manifest_version_code", "71532"),
            ("resolution", "900*1600"), ("dpi", "320"),
            ("update_version_code", "71532"), ("host_abi", "arm64-v8a"),
            ("dragon_device_type", "pad"), ("pv_player", "71532"),
            ("compliance_status", "0"), ("need_personal_recommend", "1"),
            ("player_so_load", "1"), ("is_android_pad_screen", "0"),
            ("rom_version", "PQ3A.190705.10241111+release-keys"),
            ("cdid", "b4f93387-5319-4134-aab9-2cd4e9279b8f"),
            ("_rticket", String(nowMs()))]
        params.sort { $0.0 < $1.0 }
        let query = params.map { "\(goEscape($0.0))=\(goEscape($0.1))" }
            .joined(separator: "&")
        lock.lock(); detailRequestCount += 1; lock.unlock()
        let text = await httpText(
            url: hosts[1] + path + "?" + query, method: "POST",
            headers: [("User-Agent", detailUA),
                      ("Accept", "application/json"),
                      ("Content-Type", "application/json; charset=utf-8")],
            body: Data(payload), timeout: 10)
        guard let text, let json = parseJSON(text) else { return nil }
        if lastMode.hasPrefix("v5 签名三域名") || lastMode == "未请求" {
            lastMode = "无签名（旧路径）"
        }
        return json
    }

    private static func parseDetail(_ json: [String: Any]) -> HGDetail? {
        guard let data = json["data"] as? [String: Any],
              let video = data["video_data"] as? [String: Any] else { return nil }
        var detail = HGDetail()
        detail.title = video["series_title"] as? String ?? ""
        detail.cover = (video["series_cover"] as? String)
            ?? (video["cover_url"] as? String) ?? ""
        detail.intro = (video["series_intro"] as? String)
            ?? (video["video_desc"] as? String) ?? ""
        detail.label = video["episode_right_text"] as? String ?? ""
        detail.episodeCnt = (video["episode_cnt"] as? NSNumber)?.intValue ?? 0
        // 分集列表键名兜底：video_list 为主，episode_list/vid_list 备选，
        // 行内 vid/id/video_id 任一（上游换键名不再整表丢集）。任一行
        // 拿不到 vid 整表作废（安卓 vidsOf 中间有空洞当整份不可用，
        // 跳过空行会让集序错位）。
        let list = (video["video_list"] as? [Any])
            ?? (video["episode_list"] as? [Any])
            ?? (video["vid_list"] as? [Any]) ?? []
        var vids: [String] = []
        var broken = false
        for item in list {
            var vid = ""
            if let row = item as? [String: Any] {
                vid = idString(row["vid"])
                if vid.isEmpty { vid = idString(row["video_id"]) }
                if vid.isEmpty { vid = idString(row["id"]) }
            } else {
                vid = idString(item)
            }
            if vid.isEmpty { broken = true; break }
            vids.append(vid)
        }
        detail.vids = broken ? [] : vids
        if detail.episodeCnt == 0 { detail.episodeCnt = detail.vids.count }
        return detail
    }

    private static func parseAlbum(_ json: [String: Any]) -> HGDetail? {
        guard let data = json["data"] as? [String: Any],
              let album = data["album_data"] as? [String: Any],
              let list = album["video_detail_list"] as? [Any],
              !list.isEmpty else { return nil }
        let details = data["video_detail_data"] as? [String: Any] ?? [:]
        var detail = HGDetail()
        detail.album = true
        detail.title = album["title"] as? String ?? ""
        detail.cover = album["cover"] as? String ?? ""
        detail.intro = album["intro"] as? String ?? ""
        for item in list {
            guard let row = item as? [String: Any] else { continue }
            var sid = row["series_id_str"] as? String ?? ""
            if sid.isEmpty { sid = idString(row["series_id"]) }
            var vid = ""
            if let one = details[sid] as? [String: Any],
               let video = one["video_data"] as? [String: Any],
               let wl = video["video_list"] as? [Any],
               let first = wl.first as? [String: Any] {
                vid = idString(first["vid"])
            }
            if vid.isEmpty { vid = sid }
            if vid.isEmpty { continue }
            detail.vids.append(vid)
            detail.titles.append(row["series_title"] as? String ?? "")
        }
        if detail.vids.isEmpty { return nil }
        detail.episodeCnt = detail.vids.count
        detail.label = labelWithEpisodeCount(album["episode_entrance_text"])
        if detail.label.isEmpty {
            detail.label = labelWithEpisodeCount(album["sub_title_list"])
        }
        if detail.label.isEmpty { detail.label = "共 \(detail.vids.count) 集" }
        return detail
    }

    /// 从副标题数组挑带「集」的那条，多个取最后一个（安卓同口径）。
    private static func labelWithEpisodeCount(_ value: Any?) -> String {
        guard let list = value as? [Any] else { return "" }
        var picked = ""
        for item in list {
            if let text = item as? String, text.contains("集") {
                picked = text
            }
        }
        return picked
    }

    private static func shortHost(_ host: String) -> String {
        guard let at = host.range(of: "sinfonline") else { return host }
        return String(host[at.upperBound...])
            .replacingOccurrences(of: ".fqnovel.com", with: "")
    }

    // MARK: 取流（multi_video_model / video_tab）
    /// 本地取流：主接口 → video_tab → b 域主接口，同一身份重试一轮；
    /// 连续三轮全空丢身份（安卓 HongguoDirect.fetch 同序）。quality 为
    /// "auto" 或档位数字串（360/480/720/1080），本地按档选片源。
    static func play(vid: String, album: Bool,
                     quality: String) async -> HGStream? {
        await playCandidates(vid: vid, album: album, quality: quality).first
    }
    /// 候选片源列表：主选在前、其余档位/编码在后，prepare 失败逐个换
    /// （安卓只回一个 StreamInfo，候选列表是 AVPlayer 换档需要，
    /// 层序/重试/身份策略与安卓 HongguoDirect.fetch 逐项一致）：
    /// - 同一身份重试一次（间隔 500ms），三层主接口→video_tab→b 域；
    /// - 主接口近 90 秒整片空过（primaryEmptyAt）先走 video_tab，
    ///   再回主接口、b 域；
    /// - 主接口抛错（非 2xx/网络/code!=0）本轮直接作废等重试，
    ///   不打 tab/b（安卓 fetchModel 异常进 catch）；tab/b 各自
    ///   异常被吞、继续下一层；空正文（200+0B）是「空」不是异常，
    ///   正常换层；
    /// - 全空记 6 秒冷却（冷却内真播放直接回空走 API 后端垫底，
    ///   安卓冷却内问后端同义），连续三轮全空 dropIdentity，
    ///   计数不重置（安卓 consecutiveEmpty 丢身份后不清零，下轮
    ///   再全空再丢，直到成功才清）；
    /// - speculative=安卓 background 预热：只打主接口一层一次，
    ///   失败不设冷却、不攒连续全空、不重试、不换身份，预热
    ///   绝不毒化紧接着的真播放。
    /// 绝不全空当场换新设备连打——刚注册就取址的新设备判得极严，
    /// 越换越坏（安卓注释原话）；换身份只发生在详情签名轮与
    /// 这里连续三轮全空两处。
    static func playCandidates(vid: String, album: Bool,
                               quality: String,
                               speculative: Bool = false) async -> [HGStream] {
        guard isNumericId(vid) else { return [] }
        let now = Date().timeIntervalSince1970 * 1000
        if lastAllEmptyAt > 0, now - lastAllEmptyAt < 6000 {
            if !speculative { lastMode = "上游刚连续返回空片源，冷却中" }
            return []
        }
        guard let device = await identity() else {
            lastMode = "匿名设备注册失败"
            return []
        }
        let attempts = speculative ? 1 : 2
        for attempt in 0..<attempts {
            let preferTab = !speculative
                && Date().timeIntervalSince1970 * 1000 - primaryEmptyAt < 90_000
            // nil=主接口抛错（安卓异常），[]=空正文/无片源，两者分开。
            var infos: [HGStream]? = preferTab ? [] : await fetchModelLayer(
                vid: vid, device: device, album: album, quality: quality)
            if infos != nil {
                if infos!.isEmpty, !speculative {
                    if !preferTab {
                        primaryEmptyAt = Date().timeIntervalSince1970 * 1000
                    }
                    if let tab = await fetchTab(vid: vid, device: device,
                                                quality: quality),
                       !tab.isEmpty {
                        infos = tab
                    }
                }
                if infos!.isEmpty, !speculative, preferTab {
                    if let primary = await fetchModelLayer(
                        vid: vid, device: device, album: album,
                        quality: quality), !primary.isEmpty {
                        infos = primary
                    }
                }
                if infos!.isEmpty, !speculative {
                    if let alt = await fetchModel(
                        host: hosts[1], vid: vid, device: device,
                        album: album, quality: quality, shape: 0),
                       !alt.isEmpty {
                        infos = alt
                    }
                }
                if let got = infos, !got.isEmpty {
                    consecutiveEmpty = 0
                    lastAllEmptyAt = 0
                    rememberRecent(vid: vid, quality: quality, streams: got)
                    return got
                }
            }
            if attempt + 1 < attempts {
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
        }
        if speculative { return [] }
        lastAllEmptyAt = Date().timeIntervalSince1970 * 1000
        consecutiveEmpty += 1
        if consecutiveEmpty >= 3 {
            dropIdentity()
        }
        lastMode = "本地取流三层均为空片源"
        // 近期成功地址兜底（安卓 recall：30 分钟内 Range 探活后复用），
        // 探活不过回空，API 层再走后端垫底。
        if let recent = await recallRecent(vid: vid, quality: quality) {
            lastMode = "本地取流全空，复用近期成功地址"
            return recent
        }
        return []
    }

    // 近期成功地址（安卓 RECENT：按 vid+画质记、30 分钟、最多 12 条）。
    private static var recentStreams:
        [String: (streams: [HGStream], at: Double)] = [:]
    private static func rememberRecent(vid: String, quality: String,
                                       streams: [HGStream]) {
        lock.lock()
        recentStreams["\(vid)|\(quality)"] =
            (streams, Date().timeIntervalSince1970 * 1000)
        while recentStreams.count > 12 {
            guard let oldest = recentStreams.min(by: { $0.value.at < $1.value.at })
            else { break }
            recentStreams.removeValue(forKey: oldest.key)
        }
        lock.unlock()
    }
    private static func recallRecent(vid: String,
                                     quality: String) async -> [HGStream]? {
        let key = "\(vid)|\(quality)"
        lock.lock()
        let row = recentStreams[key]
        lock.unlock()
        guard let row,
              Date().timeIntervalSince1970 * 1000 - row.at <= 30 * 60 * 1000,
              let first = row.streams.first else {
            if row != nil {
                lock.lock(); recentStreams.removeValue(forKey: key); lock.unlock()
            }
            return nil
        }
        // 1 字节 Range 探活（安卓 recall 同口径：200/206 才算数）。
        let probe = await httpFetch(
            url: first.url, method: "GET",
            headers: [("User-Agent", playbackUA),
                      ("Referer", "https://novel.snssdk.com/"),
                      ("Range", "bytes=0-0")],
            body: nil, timeout: 16)
        if probe.failed {
            lock.lock(); recentStreams.removeValue(forKey: key); lock.unlock()
            return nil
        }
        return row.streams
    }

    /// 安卓 fetchModel：a 域主接口抛错（网络/HTTP 错误/code!=0）
    /// 才换 b 域；空正文回 [] 不换（换节点一样空，白多一次请求
    /// 只会加重风控，b 域由外层第三层再问）。
    private static func fetchModelLayer(vid: String, device: HGDevice,
                                        album: Bool,
                                        quality: String) async -> [HGStream]? {
        if let infos = await fetchModel(host: hosts[0], vid: vid,
                                        device: device, album: album,
                                        quality: quality, shape: 0) {
            return infos
        }
        return await fetchModel(host: hosts[1], vid: vid, device: device,
                                album: album, quality: quality, shape: 0)
    }

    /// 单次主接口请求。nil=抛错（安卓 IOException），[]=空/无片源。
    private static func fetchModel(host: String, vid: String,
                                   device: HGDevice, album: Bool,
                                   quality: String,
                                   shape: Int) async -> [HGStream]? {
        let now = nowMs()
        let values = playerQuery(device, now: now)
        let group = album ? "1001" : "1004"
        let grouped = "{\"biz_param\":{\"detail_page_version\":0,"
            + "\"device_level\":\(modelLevel),"
            + "\"disable_digg_stat\":false,\"disable_video_relate_book\":false,"
            + "\"need_all_video_definition\":true,\"need_mp4_align\":false,"
            + "\"use_os_player\":false,\"use_server_dns\":false,"
            + "\"video_platform\":1024},"
            + "\"mixed_video_id_map\":{\"\(group)\":[\"\(vid)\"]},"
            + "\"dr_scene\":\"player\"}"
        let endpoint: String
        let payload: String
        switch shape {
        case 1:
            endpoint = host + playerPathV5
            payload = grouped
        case 2:
            endpoint = host + playerPathFlat
            payload = "{\"video_id\":\"\(vid)\",\"biz_param\":{"
                + "\"detail_page_version\":0,\"device_level\":1,"
                + "\"disable_digg_stat\":false,"
                + "\"disable_video_relate_book\":false,"
                + "\"from_video_id\":\"\",\"need_all_video_definition\":true,"
                + "\"need_mp4_align\":false,\"use_os_player\":false,"
                + "\"use_server_dns\":false,"
                + "\"video_id_type\":\(album ? 1 : 0),"
                + "\"video_platform\":3,\"source\":0}}"
        default:
            endpoint = host + playerPath
            payload = grouped
        }
        let body = gzip(Array(payload.utf8))
        guard let signed = HongguoV5.signPlayback(
            base: endpoint, values: values, body: body, nowMs: now)
        else { return nil }
        var headers = signed.headers
        headers.append(("User-Agent", playbackUA))
        headers.append(("x-ss-dp", "8662"))
        headers.append(("Accept",
                        "application/json; charset=utf-8,application/x-protobuf"))
        headers.append(("Content-Type", "application/json; charset=utf-8"))
        headers.append(("Content-Encoding", "gzip"))
        headers.append(("x-ss-stub", hgHexText(hgMD5(body)).uppercased()))
        headers.append(("lc", "101"))
        headers.append(("x-reading-request",
                        "\(now)-\(hgRandom32() % 1_000_000_000)"))
        headers.append(("x-xs-from-web", "0"))
        // 安卓 HongguoDirect.HTTP：connect 8s/read 10s/call 16s。
        let result = await httpFetch(url: signed.url, method: "POST",
                                     headers: headers, body: Data(body),
                                     timeout: 16)
        if result.failed { return nil }
        if result.emptyBody { return [] }
        guard let text = result.text else { return nil }
        let infos = await parsePlay(text, vid: vid, quality: quality)
        if let infos, !infos.isEmpty {
            lastMode = "v5 主接口 · \(shortHost(host))"
        }
        return infos
    }

    /// video_tab GET（a 域、73932 头、空字节摘要签名）。
    /// nil=抛错（外层吞掉换下一层），[]=空/无片源。
    private static func fetchTab(vid: String, device: HGDevice,
                                 quality: String) async -> [HGStream]? {
        let now = nowMs()
        let values = tabQuery(device, vid: vid, now: now)
        guard let signed = HongguoV5.signPlayback(
            base: hosts[0] + tabPath, values: values,
            body: HGBytes(), nowMs: now) else { return nil }
        // video_tab 是 GET，绝不能带 POST 专用头（x-ss-stub/Content-Type 等），
        // signPlayback 本来就不生成这些头，这里只补 UA/Accept。
        var headers = signed.headers
        headers.append(("User-Agent", tabUA))
        headers.append(("Accept", "application/json; charset=utf-8"))
        headers.append(("Accept-Language", "zh-CN,zh;q=0.9"))
        let result = await httpFetch(url: signed.url, method: "GET",
                                     headers: headers, body: nil,
                                     timeout: 16)
        if result.failed { return nil }
        if result.emptyBody { return [] }
        guard let text = result.text else { return nil }
        let infos = await parsePlay(text, vid: vid, quality: quality)
        if let infos, !infos.isEmpty { lastMode = "v5 video_tab" }
        return infos
    }

    /// 解析 multi_video_model 响应并按画质选档。auto=最高档；指定档位时
    /// 精确命中优先，没有则取不高于目标的最高档，再没有取最低档。
    /// nil=安卓 parse 抛错（非 JSON / code!=0 / fallback 二次请求失败，
    /// 主接口本轮作废），[]=安卓 parse 回 null（无 data/无此 vid/
    /// 无 video_model/无兼容片源，正常换层）。分集只认 data["1004"]
    /// → video_model_data → data 下的精确 vid（安卓同序，不拿
    /// 第一个 entry 顶替，顶错就是播错集）。
    private static func parsePlay(_ text: String, vid: String,
                                  quality: String) async -> [HGStream]? {
        guard let json = parseJSON(text) else { return nil }
        let code = (json["code"] as? NSNumber)?.intValue
            ?? (json["Code"] as? NSNumber)?.intValue ?? 0
        guard code == 0 else { return nil }
        guard let data = json["data"] as? [String: Any] else { return [] }
        var entries = data["1004"] as? [String: Any]
        if entries == nil { entries = data["video_model_data"] as? [String: Any] }
        if entries == nil { entries = data }
        guard let entries,
              let entry = entries[vid] as? [String: Any],
              let model = asObject(entry["video_model"])
        else { return [] }
        var source = model
        if !hasInlineList(model) {
            let fallback = model["fallback_api"] as? String ?? ""
            if fallback.isEmpty { return [] }
            // fallback 二次请求失败安卓抛错（本轮作废），回了 JSON
            // 但 Code!=0/无 data 才回 null 换层。
            let outerResult = await httpFetch(
                url: fallback, method: "GET",
                headers: [("User-Agent", playbackUA)], body: nil,
                timeout: 16)
            if outerResult.failed || outerResult.emptyBody { return nil }
            guard let outerText = outerResult.text,
                  let outer = parseJSON(outerText) else { return nil }
            guard let info = outer["video_info"] as? [String: Any],
                  ((outer["Code"] as? NSNumber)?.intValue ?? 0) == 0,
                  ((info["Code"] as? NSNumber)?.intValue ?? 0) == 0,
                  let inner = info["data"] as? [String: Any]
            else { return [] }
            source = inner
        }
        var seed: HGBytes? = nil
        let seedText = (model["key_seed"] as? String)
            ?? (source["key_seed"] as? String) ?? ""
        if !seedText.isEmpty { seed = hgDecode64(seedText) }
        var rows: [[String: Any]] = []
        if let list = source["video_list"] as? [Any] {
            rows = list.compactMap { $0 as? [String: Any] }
        } else if let map = source["video_list"] as? [String: Any] {
            rows = map.values.compactMap { $0 as? [String: Any] }
        }
        if rows.isEmpty { return [] }
        struct Candidate {
            var row: [String: Any]
            var height: Int
            var h264: Bool
        }
        var candidates: [Candidate] = []
        for row in rows {
            let meta = row["video_meta"] as? [String: Any]
            let codec = ((row["codec_type"] as? String)
                ?? (meta?["codec_type"] as? String) ?? "").lowercased()
            let gear = (row["gear_des_key"] as? String ?? "").lowercased()
            if codec.contains("bytevc2") || codec.contains("h266")
                || codec.contains("vvc") || gear.contains("bytevc2")
                || gear.contains("h266") { continue }
            // 档位按 effectiveDefinition（definition 数字/短边），竖屏
            // 1080 档 vheight=1920，拿 vheight 比档位会选错档。
            var height = qualityNumber(
                (meta?["definition"] as? String)
                ?? (row["definition"] as? String) ?? "")
            if height <= 0 {
                let w = (meta?["vwidth"] as? NSNumber)?.intValue ?? 0
                let h = (meta?["vheight"] as? NSNumber)?.intValue ?? 0
                height = (w > 0 && h > 0) ? min(w, h) : max(w, h)
            }
            candidates.append(Candidate(
                row: row, height: height,
                h264: codec == "h264" || codec == "avc" || codec == "avc1"))
        }
        if candidates.isEmpty { return [] }
        let target = quality == "auto" ? 0 : (Int(quality) ?? 0)
        let sorted = candidates.sorted {
            if $0.height != $1.height { return $0.height > $1.height }
            return $0.h264 && !$1.h264
        }
        // 主选按目标档，其余候选按档位降序跟在后面供 prepare 失败换档；
        // h264 候选提前一位作编码兜底（HEVC 机型/profile 被拒时换）。
        var ordered: [Candidate] = []
        if target <= 0 {
            ordered = sorted
        } else if let exact = sorted.first(where: { $0.height == target }) {
            ordered = [exact] + sorted.filter { $0.height != target }
        } else if let under = sorted.first(where: { $0.height < target }) {
            ordered = [under] + sorted.filter { $0.height != under.height }
        } else {
            ordered = Array(sorted.reversed())
        }
        // h264 候选提前到第二位作编码兜底：auto 最高 HEVC 若被
        // AVFoundation 拒（profile/level），下一候选就是 h264，不用
        // 一路降档试到最后才轮到。
        if ordered.count > 2, !ordered[0].h264, !ordered[1].h264,
           let at = ordered.firstIndex(where: { $0.h264 }) {
            let h264 = ordered.remove(at: at)
            ordered.insert(h264, at: 1)
        }
        var streams: [HGStream] = []
        for cand in ordered {
            guard var url = firstUrl(cand.row) else { continue }
            if let seed, let decrypted = decryptUrl(url, seed: seed) {
                url = decrypted
            }
            var spade = cand.row["spade_a"] as? String ?? ""
            if spade.isEmpty,
               let encrypt = cand.row["encrypt_info"] as? [String: Any] {
                spade = encrypt["spade_a"] as? String ?? ""
            }
            // 安卓同口径：spade 派生不出 key 也照回片源（key=nil），
            // prepare 验头部 encv/sinf 会拦住真加密流并换下一候选，
            // 不在这里整档丢弃。
            var key: HGBytes? = nil
            if !spade.isEmpty { key = deriveKey(spade) }
            let meta = cand.row["video_meta"] as? [String: Any]
            var qualityText = (meta?["definition"] as? String)
                ?? (cand.row["definition"] as? String) ?? ""
            let number = qualityText.filter { $0.isNumber }
            qualityText = number.isEmpty ? String(cand.height) : number
            if !streams.contains(where: { $0.url == url }) {
                streams.append(HGStream(url: url, key: key,
                                        quality: qualityText, vid: vid))
            }
            // backup_url 也作独立候选（主 CDN 403 时换备线），与主 URL
            // 同口径解 key_seed/base64，seed 加密场景下裸 backup 是坏的。
            var backup = cand.row["backup_url"] as? String ?? ""
            if !backup.hasPrefix("http"), !backup.isEmpty,
               let raw = hgDecode64(backup),
               let decoded = String(bytes: raw, encoding: .utf8)?
                   .trimmingCharacters(in: .whitespaces),
               decoded.hasPrefix("http") {
                backup = decoded
            }
            if let seed, backup.hasPrefix("http"),
               let decrypted = decryptUrl(backup, seed: seed) {
                backup = decrypted
            }
            if backup.hasPrefix("http"), backup != url,
               !streams.contains(where: { $0.url == backup }) {
                streams.append(HGStream(url: backup, key: key,
                                        quality: qualityText, vid: vid))
            }
        }
        return streams
    }
    private static func hasInlineList(_ model: [String: Any]) -> Bool {
        if let list = model["video_list"] as? [Any] { return !list.isEmpty }
        if let map = model["video_list"] as? [String: Any] {
            return !map.isEmpty
        }
        return false
    }
    private static func asObject(_ value: Any?) -> [String: Any]? {
        if let dict = value as? [String: Any] { return dict }
        if let text = value as? String {
            let trimmed = text.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("{"), let json = parseJSON(trimmed) {
                return json
            }
            if let raw = hgDecode64(trimmed),
               let decoded = String(bytes: raw, encoding: .utf8) {
                return parseJSON(decoded)
            }
        }
        return nil
    }
    private static func firstUrl(_ row: [String: Any]) -> String? {
        let main = row["main_url"] as? String ?? ""
        if main.hasPrefix("http") { return main }
        if !main.isEmpty, let raw = hgDecode64(main),
           let decoded = String(bytes: raw, encoding: .utf8)?
            .trimmingCharacters(in: .whitespaces),
           decoded.hasPrefix("http") {
            return decoded
        }
        let backup = row["backup_url"] as? String ?? ""
        if backup.hasPrefix("http") { return backup }
        if let list = row["backup_url_list"] as? [Any] {
            for item in list {
                if let s = item as? String, s.hasPrefix("http") { return s }
            }
        }
        return nil
    }
    /// definition 文案/宽度归一到档位数字（桌面 qualityNumber 同表）。
    static func qualityNumber(_ value: String) -> Int {
        for tier in [2160, 1440, 1080, 720, 576, 540, 480, 360] {
            if value.contains(String(tier)) { return tier }
        }
        let map = [1920: 1080, 1280: 720, 1024: 576, 854: 480, 640: 360]
        if let n = Int(value.filter { $0.isNumber }) {
            return map[n] ?? n
        }
        return 0
    }

    // MARK: spade_a → CENC key / key_seed 解 URL
    /// 与桌面 deriveKey / 安卓 MediaCrypto.deriveKey 同算法：新算法优先，旧算法兜底。
    static func deriveKey(_ value: String) -> HGBytes? {
        let s = value.trimmingCharacters(in: .whitespaces)
        guard !s.isEmpty, s.count <= 1024,
              let raw = hgDecode64(s) else { return nil }
        guard raw.count >= 3 else { return nil }
        func popcount(_ v: Int) -> Int { v.nonzeroBitCount }
        // 新算法
        let tagLength = Int(raw[0] ^ raw[1] ^ raw[2]) - 48
        let contentLength = raw.count - tagLength - 1
        if tagLength >= 1, contentLength >= 33, contentLength < raw.count {
            let seed = raw[raw.count - tagLength - 2]
                ^ raw[raw.count - tagLength - 1]
            let tag = (0..<tagLength).map {
                raw[raw.count - tagLength + $0] ^ seed
            }
            let tagStr = String(bytes: tag, encoding: .utf8) ?? ""
            if tagStr != "app_v2" && tagStr != "web_v2" {
                var decoded = HGBytes(repeating: 0, count: contentLength)
                var prevEven = 250, prevOdd = 85
                for idx in 0..<contentLength {
                    let cur = Int(raw[1 + idx])
                    let prev = idx & 1 == 0 ? prevEven : prevOdd
                    if idx & 1 == 0 { prevEven = cur } else { prevOdd = cur }
                    decoded[idx] = UInt8(
                        ((prev ^ cur) - 21 - popcount(idx)) & 255)
                }
                let c0 = Int(decoded[0])
                let padding: Int? = (0x30...0x39).contains(c0) ? c0 - 0x30
                    : (0x61...0x7a).contains(c0) ? c0 - 0x61 + 10 : nil
                if let padding, contentLength - padding - 1 == 32,
                   let hexKey = String(bytes: Array(decoded[1..<33]),
                                       encoding: .ascii),
                   let key = hgHexStrict(hexKey), key.count == 16 {
                    return key
                }
            }
        }
        // 旧算法兜底
        let length = min(raw.count - Int(raw[0] ^ raw[1] ^ raw[2]) + 47,
                         raw.count - 1)
        guard length >= 33 else { return nil }
        var work = Array(raw[1..<(1 + length)])
        var a = 85, b = 246
        for i in 0..<work.count {
            let old = Int(work[i])
            let previous = i & 1 != 0 ? a : b
            if i & 1 != 0 { a = old } else { b = old }
            work[i] = UInt8((-21 - popcount(i) + (previous ^ old)) & 255)
        }
        guard let hexKey = String(bytes: Array(work[1..<33]),
                                  encoding: .ascii),
              let key = hgHexStrict(hexKey), key.count == 16
        else { return nil }
        return key
    }

    /// key_seed 加密的 main_url 解密（安卓 MediaCrypto.decryptUrl 同算法）。
    static func decryptUrl(_ value: String, seed: HGBytes) -> String? {
        guard let raw = hgDecode64(value) else { return nil }
        guard raw.count >= 20, raw[0] == 0xa8, raw[2] == 1, raw[3] == 0
        else { return nil }
        let constants = hgHex(
            "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524"
            + "f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58")
        let h = hgSHA512(hgSHA512(seed) + constants)
        let cipherLen = (raw.count - 4) / 16 * 16
        var bytes = HGAES.cbcDecrypt(key: Array(h[0..<16]),
                                     iv: Array(h[16..<32]),
                                     data: Array(raw[4..<(4 + cipherLen)]))
        if let last = bytes.last {
            let padding = Int(last)
            if padding >= 1, padding <= 16, padding <= bytes.count {
                bytes.removeLast(padding)
            }
        }
        while bytes.last == 0 { bytes.removeLast() }
        return String(bytes: bytes, encoding: .utf8)
    }
}

// MARK: 演员表 / 参演作品（安卓 HongguoCaster 本地链照抄，关后端也能出）
// 此前 iOS cast/castWorks 只走后端，关后端演员/出品方整块空白（Gy 277
// 实测）。协议与安卓 HongguoCaster + 后端 getCast/getActorWorks 同源：
// 固定 HongguoV5.device 身份（绝不用落盘 identity()——实测落盘身份请求
// video_detail 拿不到 celebrities，真人剧会掉进漫剧兜底把角色名错显示
// 成主演/配角；也不 dropIdentity），73532 档位，域名序 a→c→b，
// 成功判定抄后端 castRequest：2xx + JSON + code==0，否则换域名。
extension HongguoLocal {
    private static let castHosts = [
        "https://api5-normal-sinfonlinea.fqnovel.com",
        "https://api5-normal-sinfonlinec.fqnovel.com",
        "https://api5-normal-sinfonlineb.fqnovel.com"]
    private static let castUA = "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"

    private static func isCastNumericId(_ s: String) -> Bool {
        !s.isEmpty && s.count <= 30
            && s.allSatisfy { $0 >= "0" && $0 <= "9" }
    }
    /// 安卓 optStr：缺失/字面 "null" 一律空串。
    private static func castStr(_ d: JSONDict, _ key: String) -> String {
        let v = d.str(key)
        return v == "null" ? "" : v
    }
    private static func httpsURL(_ s: String) -> String {
        s.hasPrefix("http:") ? "https:" + String(s.dropFirst(5)) : s
    }
    private static func uidFromSchema(_ schema: String) -> String {
        for marker in ["?uid=", "&uid="] {
            if let r = schema.range(of: marker) {
                return String(schema[r.upperBound...]
                    .split(separator: "&").first ?? "")
            }
        }
        return ""
    }
    /// 作品封面 HEIC→byteimg shrink（安卓 HongguoApi.normalizeCover /
    /// AppState.normalizeCover 同规则；头像不走这里，只 http→https，
    /// 出品方 tos 头像换域名会 403）。
    private static func normalizeCastCover(_ s: String) -> String {
        let v = httpsURL(s)
        let patterns = [
            "^https://(p\\d+)-novel-sign\\.byteimg\\.com(/novel-pic/.*)$",
            "^https://(p\\d+)-reading-sign\\.fqnovelpic\\.com(/novel-pic/.*\\.heic(?:\\?.*)?)$",
        ]
        for p in patterns {
            guard let re = try? NSRegularExpression(pattern: p),
                  let m = re.firstMatch(in: v,
                                        range: NSRange(v.startIndex..., in: v)),
                  m.numberOfRanges == 3,
                  let r1 = Range(m.range(at: 1), in: v),
                  let r2 = Range(m.range(at: 2), in: v) else { continue }
            var path = String(v[r2]).components(separatedBy: "?").first ?? ""
            if let tr = path.range(of: "~tplv-[^/]*$",
                                   options: .regularExpression) {
                path = String(path[..<tr.lowerBound])
                    + "~tplv-shrink:640:0.image"
            }
            return "https://\(v[r1])-novel.byteimg.com\(path)"
        }
        return v
    }
    /// 后端 hgParseJSONBytes 同口径：>=16 位整数预处理成字符串再解析，
    /// 保 19 位 user_id/video_id/series_id 精度（NSNumber stringValue
    /// 经 Double 会丢尾数）。只动字符串外的数字 token，URL/标题里的
    /// 长数字串原样保留。
    private static func quoteLongIntegers(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count + 64)
        var inString = false
        var escaped = false
        var idx = text.startIndex
        while idx < text.endIndex {
            let c = text[idx]
            if inString {
                out.append(c)
                if escaped { escaped = false }
                else if c == "\\" { escaped = true }
                else if c == "\"" { inString = false }
                idx = text.index(after: idx)
                continue
            }
            if c == "\"" {
                inString = true
                out.append(c)
                idx = text.index(after: idx)
                continue
            }
            if (c >= "0" && c <= "9") || c == "-" {
                var end = idx
                var digits = 0
                var isInteger = true
                if text[end] == "-" { end = text.index(after: end) }
                while end < text.endIndex {
                    let d = text[end]
                    if d >= "0" && d <= "9" {
                        digits += 1
                        end = text.index(after: end)
                    } else if d == "." || d == "e" || d == "E"
                                || d == "+" || d == "-" {
                        isInteger = false
                        end = text.index(after: end)
                    } else { break }
                }
                let token = String(text[idx..<end])
                out += (isInteger && digits >= 16)
                    ? "\"" + token + "\"" : token
                idx = end
                continue
            }
            out.append(c)
            idx = text.index(after: idx)
        }
        return out
    }

    /// cast 系签名请求：sign（非 signPlayback）+ 固定 device 身份改
    /// 73532 档 + extra 追加；签名头后覆盖 UA/Accept 并补 x-ss-dp/lc，
    /// POST 补 Content-Type: application/json，GET body 传 nil。
    /// 安卓 HongguoCaster.request 原样：每域名 10s（默认 OkHttp），
    /// 首个以 "{" 开头且能解析的正文即返回（错误 JSON 也返回，
    /// 调用方按无 data 处理并走下一步），空正文/非 2xx 才换域名；
    /// 无冷却、无见 110001 停打。
    private static func castRequest(path: String,
                                    extra: [(String, String)],
                                    body: HGBytes?) async -> JSONDict? {
        for host in castHosts {
            var values = HongguoV5.device
            for key in ["version_code", "manifest_version_code",
                        "update_version_code", "pv_player"] {
                HongguoV5.setParam(&values, key, "73532")
            }
            HongguoV5.setParam(&values, "version_name", "7.3.5.32")
            for (k, v) in extra { HongguoV5.setParam(&values, k, v) }
            guard let signed = HongguoV5.sign(base: host + path,
                                              values: values, body: body,
                                              nowMs: nowMs())
            else { continue }
            var headers = signed.headers
            headers.append(("User-Agent", castUA))
            headers.append(("Accept", "application/json"))
            headers.append(("x-ss-dp", "8662"))
            headers.append(("lc", "101"))
            if body != nil {
                headers.append(("Content-Type", "application/json"))
            }
            let text = await httpText(
                url: signed.url,
                method: body == nil ? "GET" : "POST",
                headers: headers,
                body: body.map { Data($0) }, timeout: 10)
            guard let text, text.hasPrefix("{"),
                  let json = parseJSON(quoteLongIntegers(text))
            else { continue }
            return json
        }
        return nil
    }

    /// 一部剧的演员表（安卓 HongguoCaster.cast 两步）：
    /// [1] video_detail 真人剧 celebrities（带角色）；[2] 演员空或
    /// content_type==1 时 celebrity/list 分组——已有真人演员只补
    /// 出品方组（其余分组会重复/冒编剧导演），漫剧取全部分组。
    /// 姓名去重，稳定排序出品方→主演→配角→其它。失败返回空数组，
    /// 调用方（API.cast）按本地/后端优先序换另一层。
    /// 安卓 HongguoCaster.cast 直跑两步：不串行排队、不等详情
    /// 落定、不跳第一步（288 的串行/冷却跳步已撤）。
    static func cast(seriesId: String) async -> [Actor] {
        guard isCastNumericId(seriesId) else { return [] }
        var actors: [Actor] = []
        var contentType = 0
        let body = Array("{\"series_id\":\"\(seriesId)\"}".utf8)
        if let vd = await castRequest(
            path: "/novel/player/video_detail/v1/", extra: [], body: body) {
            let vdata = vd.dict("data").dict("video_data")
            contentType = vdata.int("content_type")
            for c in vdata.arr("celebrities") {
                var name = castStr(c, "nickname")
                if name.isEmpty { name = castStr(c, "name") }
                if name.isEmpty { continue }
                var role = castStr(c, "sub_title")
                if role.isEmpty { role = castStr(c, "role_name") }
                if role.hasPrefix("饰") {
                    role = String(role.dropFirst()
                        .drop(while: { $0.isWhitespace }))
                }
                actors.append(Actor(
                    name: name, duty: "", role: role,
                    avatar: httpsURL(castStr(c, "avatar")),
                    uid: uidFromSchema(castStr(c, "schema")),
                    encId: castStr(c, "encrypted_celebrity_id"),
                    intro: castStr(c, "intro")))
            }
        }
        if actors.isEmpty || contentType == 1 {
            if let j = await castRequest(
                path: "/reading/user/celebrity/list/v1/",
                extra: [("series_id", seriesId), ("list_type", "3"),
                        ("offset", "0"), ("count", "50")],
                body: nil) {
                let producerOnly = !actors.isEmpty
                var seen = Set(actors.map { $0.name })
                for grp in j.dict("data").arr("main_creator_user_list") {
                    let duty = castStr(grp, "group_type")
                    if producerOnly && duty != "出品方" { continue }
                    for ui in grp.arr("ugc_user_infos") {
                        let b = ui.dict("base_info")
                        let name = castStr(b, "user_name")
                        if name.isEmpty || seen.contains(name) { continue }
                        seen.insert(name)
                        var uid = castStr(ui, "user_id")
                        if uid.isEmpty { uid = castStr(b, "user_id") }
                        actors.append(Actor(
                            name: name, duty: duty, role: "",
                            avatar: httpsURL(castStr(b, "user_avatar")),
                            uid: uid, encId: "",
                            intro: castStr(b, "description")))
                    }
                }
            }
        }
        func dutyRank(_ duty: String) -> Int {
            switch duty {
            case "出品方": return 0
            case "主演": return 1
            case "配角": return 2
            default: return 9
            }
        }
        // Swift sorted 为稳定排序，同组内保持上游原顺序（安卓同口径）
        return actors.sorted { dutyRank($0.duty) < dutyRank($1.duty) }
    }

    /// 点头像取参演作品（安卓 HongguoCaster.castWorks）：uid 数字走
    /// profile data_list（漫剧角色），有结果直接返回；否则 encId 走
    /// celebrity/works（真人剧演员）。直接构造 Item(id:title:cover:
    /// badge:)，过滤空 id/空标题。
    static func castWorks(uid: String, encId: String) async -> [Item] {
        if isCastNumericId(uid) {
            var works: [Item] = []
            if let j = await castRequest(
                path: "/novel/commentapi/user/profile/\(uid)/v1/",
                extra: [("aid", "8662")], body: nil) {
                for row in j.dict("data").arr("data_list") {
                    let v = row.dict("video")
                    if v.isEmpty { continue }
                    let common = v.dict("common")
                    let title = castStr(common, "title")
                    let sid = castStr(v, "video_id")
                    guard !title.isEmpty, isCastNumericId(sid)
                    else { continue }
                    let sub = v.dict("expand").arr("sub_title_list")
                        .map { castStr($0, "text") }
                        .filter { !$0.isEmpty }
                        .joined(separator: "·")
                    works.append(Item(
                        id: sid, title: title,
                        cover: normalizeCastCover(castStr(common, "cover")),
                        badge: sub))
                }
            }
            if !works.isEmpty { return works }
        }
        if !encId.isEmpty {
            var works: [Item] = []
            if let j = await castRequest(
                path: "/reading/user/celebrity/works/v1/",
                extra: [("encrypted_celebrity_ids", encId),
                        ("offset", "0"), ("count", "20"),
                        ("req_scene", "0")],
                body: nil) {
                let worksObj = j.dict("data").dict("works")
                // 常态单键即 encId 本身；缺键时按后端定序遍历全部键
                let keys = worksObj[encId] != nil
                    ? [encId] : worksObj.keys.sorted()
                for key in keys {
                    for v in worksObj.dict(key).arr("video_list") {
                        let title = castStr(v, "title")
                        let sid = castStr(v, "series_id")
                        guard !title.isEmpty, !sid.isEmpty else { continue }
                        works.append(Item(
                            id: sid, title: title,
                            cover: normalizeCastCover(castStr(v, "cover")),
                            badge: castStr(v, "sub_title")))
                    }
                }
            }
            return works
        }
        return []
    }
}

// MARK: - CENC 解密（third_party MediaCrypto 同算法）

enum HGMediaCrypto {
    struct Sample {
        var start: Int64
        var end: Int64
        var iv: HGBytes
        var encryptedOffset: Int64 = 0
    }
    struct Prepared {
        var header: HGBytes
        var samples: [Sample]
    }
    private struct Box {
        var start: Int
        var end: Int
        var body: Int
        var type: String
    }
    private static func u32(_ d: HGBytes, _ at: Int) -> Int64 {
        Int64(UInt32(bitPattern: hgI32BE(d, at)))
    }
    private static func i64(_ d: HGBytes, _ at: Int) -> Int64 {
        var v: UInt64 = 0
        for i in 0..<8 { v = (v << 8) | UInt64(d[at + i]) }
        return Int64(bitPattern: v)
    }
    private static func box(_ data: HGBytes, _ at: Int,
                            _ limit: Int) -> Box? {
        if at < 0 || at + 8 > limit { return nil }
        var size = u32(data, at)
        var header = 8
        if size == 1 {
            if at + 16 > limit { return nil }
            size = i64(data, at + 8)
            header = 16
        }
        if size == 0 { size = Int64(limit - at) }
        if size < Int64(header) || size > Int64(limit - at) { return nil }
        let type = String(bytes: Array(data[(at + 4)..<(at + 8)]),
                          encoding: .ascii) ?? ""
        return Box(start: at, end: at + Int(size), body: at + header,
                   type: type)
    }
    private static func find(_ data: HGBytes, _ type: String,
                             _ start: Int, _ limit: Int) -> Box? {
        guard start <= limit - 8 else { return nil }
        let first = Array(type.utf8)[0]
        for at in start...(limit - 8) where data[at + 4] == first {
            if let b = box(data, at, limit), b.type == type { return b }
        }
        return nil
    }
    /// ftyp+moov 头部总长；索引不在文件开头直接抛错（上层回退后端）。
    static func headerEnd(first: HGBytes, total: Int64) throws -> Int {
        func typeAt(_ at: Int) -> String {
            String(bytes: Array(first[(at + 4)..<(at + 8)]),
                   encoding: .ascii) ?? ""
        }
        guard first.count >= 16, typeAt(0) == "ftyp" else {
            throw APIError(message: "不支持的视频容器")
        }
        let ftyp = u32(first, 0)
        guard ftyp >= 8, ftyp + 8 <= Int64(first.count),
              typeAt(Int(ftyp)) == "moov" else {
            throw APIError(message: "视频索引不在文件开头")
        }
        let size = u32(first, Int(ftyp))
        let end = ftyp + size
        guard size >= 8, end <= total, end <= 8 * 1024 * 1024 else {
            throw APIError(message: "视频索引大小异常")
        }
        return Int(end)
    }
    static func prepare(data: HGBytes, key: HGBytes?) throws -> Prepared {
        guard key != nil else { return Prepared(header: data, samples: []) }
        guard let moov = box(data, Int(u32(data, 0)), data.count),
              moov.type == "moov" else {
            throw APIError(message: "视频索引不完整")
        }
        var samples: [Sample] = []
        var header = data
        var cursor = moov.body
        while cursor < moov.end {
            guard let track = box(data, cursor, moov.end) else {
                throw APIError(message: "视频轨道格式异常")
            }
            cursor = track.end
            if track.type != "trak" { continue }
            guard let stbl = find(data, "stbl", track.body, track.end),
                  let saiz = find(data, "saiz", stbl.body, stbl.end)
            else { continue }
            guard let saio = find(data, "saio", stbl.body, stbl.end) else {
                throw APIError(message: "视频加密索引缺失")
            }
            guard let stsz = find(data, "stsz", stbl.body, stbl.end) else {
                throw APIError(message: "样本索引缺失")
            }
            guard let stsc = find(data, "stsc", stbl.body, stbl.end) else {
                throw APIError(message: "块索引缺失")
            }
            guard let chunks = find(data, "stco", stbl.body, stbl.end)
                    ?? find(data, "co64", stbl.body, stbl.end) else {
                throw APIError(message: "块偏移缺失")
            }
            func count(_ at: Int, _ limit: Int) throws -> Int {
                guard at + 4 <= limit else {
                    throw APIError(message: "索引越界")
                }
                let v = u32(data, at)
                guard v <= 200000 else {
                    throw APIError(message: "索引数量过大")
                }
                return Int(v)
            }
            let n = try count(stsz.body + 8, stsz.end)
            let defaultSize = u32(data, stsz.body + 4)
            if defaultSize == 0, stsz.body + 12 + n * 4 > stsz.end {
                throw APIError(message: "样本索引截断")
            }
            let sizes: [Int64] = (0..<n).map {
                defaultSize > 0 ? defaultSize
                    : u32(data, stsz.body + 12 + $0 * 4)
            }
            let chunkCount = try count(chunks.body + 4, chunks.end)
            let width = chunks.type == "co64" ? 8 : 4
            if chunks.body + 8 + chunkCount * width > chunks.end {
                throw APIError(message: "块偏移截断")
            }
            let offsets: [Int64] = (0..<chunkCount).map {
                width == 8 ? i64(data, chunks.body + 8 + $0 * width)
                    : u32(data, chunks.body + 8 + $0 * width)
            }
            let entryCount = try count(stsc.body + 4, stsc.end)
            if stsc.body + 8 + entryCount * 12 > stsc.end || entryCount == 0 {
                throw APIError(message: "块索引截断")
            }
            let entries: [(Int64, Int64)] = (0..<entryCount).map {
                (u32(data, stsc.body + 8 + $0 * 12),
                 u32(data, stsc.body + 12 + $0 * 12))
            }
            let sizeBase = saiz.body + 4
                + (hgI32BE(data, saiz.body) & 1 != 0 ? 8 : 0)
            if sizeBase + 5 > saiz.end {
                throw APIError(message: "辅助索引截断")
            }
            let auxDefault = Int(data[sizeBase])
            let auxCount = try count(sizeBase + 1, saiz.end)
            if auxCount != n
                || (auxDefault == 0 && sizeBase + 5 + n > saiz.end) {
                throw APIError(message: "辅助索引数量不一致")
            }
            let auxSizes: [Int] = (0..<n).map {
                auxDefault > 0 ? auxDefault : Int(data[sizeBase + 5 + $0])
            }
            let offsetBase = saio.body + 4
                + (hgI32BE(data, saio.body) & 1 != 0 ? 8 : 0)
            let offsetWidth = data[saio.body] == 1 ? 8 : 4
            if try count(offsetBase, saio.end) != 1
                || offsetBase + 4 + offsetWidth > saio.end {
                throw APIError(message: "不支持的辅助索引布局")
            }
            var aux = offsetWidth == 8
                ? i64(data, offsetBase + 4) : u32(data, offsetBase + 4)
            let auxEnd = aux + Int64(auxSizes.reduce(0, +))
            if aux < 0 || auxEnd > Int64(data.count) {
                throw APIError(message: "辅助数据超出索引范围")
            }
            var sampleIndex = 0
            var entry = 0
            for chunk in 0..<offsets.count {
                while entry + 1 < entries.count,
                      entries[entry + 1].0 <= Int64(chunk + 1) {
                    entry += 1
                }
                let perChunk = entries[entry].1
                if perChunk > Int64(n - sampleIndex)
                    || entries[entry].0 > Int64(chunk + 1) {
                    throw APIError(message: "样本与块数量不一致")
                }
                var position = offsets[chunk]
                for _ in 0..<perChunk {
                    let length = sizes[sampleIndex]
                    let auxSize = auxSizes[sampleIndex]
                    if position < 0 || length <= 0 || auxSize < 8 {
                        throw APIError(message: "样本索引异常")
                    }
                    let iv = Array(data[Int(aux)..<(Int(aux) + 8)])
                        + HGBytes(repeating: 0, count: 8)
                    if auxSize == 8 {
                        samples.append(Sample(start: position,
                                              end: position + length,
                                              iv: iv))
                    } else {
                        if auxSize < 10 {
                            throw APIError(message: "不支持的加密样本格式")
                        }
                        let subs = (Int(data[Int(aux) + 8]) << 8)
                            | Int(data[Int(aux) + 9])
                        if auxSize != 10 + subs * 6 {
                            throw APIError(message: "加密子样本索引异常")
                        }
                        var offset = position
                        var encrypted: Int64 = 0
                        for sub in 0..<subs {
                            let at = Int(aux) + 10 + sub * 6
                            let clear = Int64(
                                (Int(data[at]) << 8) | Int(data[at + 1]))
                            let size = u32(data, at + 2)
                            offset += clear
                            if offset + size > position + length {
                                throw APIError(message: "加密子样本越界")
                            }
                            if size > 0 {
                                samples.append(Sample(
                                    start: offset, end: offset + size,
                                    iv: iv, encryptedOffset: encrypted))
                            }
                            encrypted += size
                            offset += size
                        }
                        if offset != position + length {
                            throw APIError(message: "加密子样本长度异常")
                        }
                    }
                    position += length
                    aux += Int64(auxSize)
                    sampleIndex += 1
                }
            }
            if sampleIndex != n {
                throw APIError(message: "视频样本不完整")
            }
            // 保留 frma 里的原始编码（avc1/hev1），encv/enca 改回原名，
            // sinf 整盒改 free 并清零，AVPlayer 才认这是明文流。
            var at = stbl.body
            while at + 8 <= stbl.end {
                guard let sinf = find(data, "sinf", at, stbl.end) else { break }
                guard let frma = find(data, "frma", sinf.body, sinf.end),
                      frma.body + 4 <= frma.end else {
                    throw APIError(message: "原始编码格式缺失")
                }
                let original = Array(data[frma.body..<(frma.body + 4)])
                var entryAt = sinf.start - 1
                while entryAt >= stbl.body {
                    let type = String(
                        bytes: Array(data[entryAt..<(entryAt + 4)]),
                        encoding: .ascii) ?? ""
                    if type == "encv" || type == "enca" {
                        header.replaceSubrange(entryAt..<(entryAt + 4),
                                               with: original)
                        break
                    }
                    entryAt -= 1
                }
                header.replaceSubrange((sinf.start + 4)..<(sinf.start + 8),
                                       with: Array("free".utf8))
                for i in sinf.body..<sinf.end { header[i] = 0 }
                at = sinf.end
            }
            // senc/saiz/saio 样本已解析完，改 free 消掉 AVFoundation
            // 仍按 CENC 保护流处理的变量（ExoPlayer/mpv 容忍不代表 AVF）。
            for type in ["senc", "saiz", "saio"] {
                var scan = stbl.body
                while scan + 8 <= stbl.end {
                    guard let b = find(data, type, scan, stbl.end) else { break }
                    header.replaceSubrange((b.start + 4)..<(b.start + 8),
                                           with: Array("free".utf8))
                    scan = b.end
                }
            }
        }
        // moov 级 pssh 同样改 free
        var psshScan = moov.body
        while psshScan + 8 <= moov.end {
            guard let b = find(data, "pssh", psshScan, moov.end) else { break }
            header.replaceSubrange((b.start + 4)..<(b.start + 8),
                                   with: Array("free".utf8))
            psshScan = b.end
        }
        if samples.isEmpty {
            throw APIError(message: "视频加密索引不可用")
        }
        let sorted = samples.sorted { $0.start < $1.start }
        for i in 0..<(sorted.count - 1) where sorted[i].end > sorted[i + 1].start {
            throw APIError(message: "视频样本重叠")
        }
        return Prepared(header: header, samples: sorted)
    }

    /// 解密一段已拉取的字节（start 为其在文件中的偏移）。
    static func decrypt(data: HGBytes, start: Int64, key: HGBytes?,
                        prepared: Prepared) -> HGBytes {
        var result = data
        let end = start + Int64(data.count)
        if start < Int64(prepared.header.count) {
            let from = Int(start)
            let to = Int(min(end, Int64(prepared.header.count)))
            if to > from {
                result.replaceSubrange(
                    0..<(to - from),
                    with: prepared.header[from..<to])
            }
        }
        guard let key else { return result }
        let samples = prepared.samples
        var low = 0, high = samples.count
        while low < high {
            let middle = (low + high) / 2
            if samples[middle].end <= start { low = middle + 1 }
            else { high = middle }
        }
        var i = low
        while i < samples.count {
            let sample = samples[i]
            if sample.start >= end { break }
            let begin = max(start, sample.start)
            let stop = min(end, sample.end)
            if begin < stop {
                let relative = begin - sample.start + sample.encryptedOffset
                let skip = Int(relative % 16)
                var counter = sample.iv
                var carry = UInt64(relative / 16)
                var idx = 15
                while carry > 0, idx >= 0 {
                    let sum = UInt64(counter[idx]) + (carry & 255)
                    counter[idx] = UInt8(sum & 255)
                    carry = (carry >> 8) + (sum >> 8)
                    idx -= 1
                }
                let slice = Array(result[Int(begin - start)..<Int(stop - start)])
                let decrypted = HGAES.ctr(
                    key: key, iv: counter,
                    data: HGBytes(repeating: 0, count: skip) + slice)
                result.replaceSubrange(
                    Int(begin - start)..<Int(stop - start),
                    with: decrypted[skip...])
            }
            i += 1
        }
        return result
    }
}

#if canImport(AVFoundation)
// MARK: - 本地直链播放（AVAssetResourceLoader 边下边解）

/// Range 大块读：delegate 按网络分片收 Data、满窗即取消。
/// 旧实现用 URLSession.bytes 逐字节 async 迭代，256KB 探针就是
/// 26 万次挂起/恢复，1MB 播放窗口 104 万次——起播慢的大头在这里，
/// 不在网络。200 忽略 Range 时流式丢弃 start 之前、只留所需窗口，
/// 满窗取消，绝不整集下载进内存（安卓 RemoteVideo 同口径）。
private final class HGRangeFetch: NSObject, URLSessionDataDelegate {
    private let start: Int64
    private let want: Int64
    private var skip: Int64 = 0
    private var total: Int64 = 0
    private var buffer = Data()
    private var failure: Error? = nil
    private var continuation:
        CheckedContinuation<(bytes: HGBytes, total: Int64), Error>? = nil
    private var finished = false
    private let lock = NSLock()
    private var session: URLSession? = nil
    private var task: URLSessionDataTask? = nil

    init(start: Int64, want: Int64) {
        self.start = start
        self.want = want
    }

    func run(_ request: URLRequest) async throws
        -> (bytes: HGBytes, total: Int64) {
        try await withCheckedThrowingContinuation { cont in
            lock.lock()
            continuation = cont
            lock.unlock()
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 20
            config.timeoutIntervalForResource = 30
            // session 强持有 delegate、delegate 强持有 session，
            // finish 时 invalidate 解环；回调在 session 自带串行队列。
            let session = URLSession(configuration: config, delegate: self,
                                     delegateQueue: nil)
            self.session = session
            let task = session.dataTask(with: request)
            self.task = task
            task.resume()
        }
    }

    private func finish() {
        lock.lock()
        if finished { lock.unlock(); return }
        finished = true
        let cont = continuation
        continuation = nil
        let failure = self.failure
        let bytes = HGBytes(buffer)
        var total = self.total
        if total <= 0 { total = start + Int64(buffer.count) }
        lock.unlock()
        task?.cancel()
        session?.finishTasksAndInvalidate()
        if let failure {
            cont?.resume(throwing: failure)
        } else {
            cont?.resume(returning: (bytes, total))
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive response: URLResponse,
                    completionHandler:
                        @escaping (URLSession.ResponseDisposition) -> Void) {
        let http = response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        if status == 206 {
            // 校验 Content-Range 起始与请求一致，错位字节按请求偏移
            // 解密必成垃圾（安卓按 Content-Range 读满同口径）。
            var total: Int64 = 0
            var begin: Int64 = -1
            if let range = http?.value(forHTTPHeaderField: "Content-Range") {
                // bytes <begin>-<end>/<total>
                let parts = range.split(separator: "/")
                if parts.count == 2 {
                    total = Int64(parts[1]) ?? 0
                    let span = parts[0].split(separator: " ").last ?? ""
                    begin = Int64(span.split(separator: "-").first ?? "")
                        ?? -1
                }
            }
            guard begin == start else {
                failure = APIError(message: "视频服务器分段错位")
                completionHandler(.cancel)
                finish()
                return
            }
            self.total = total
            completionHandler(.allow)
        } else if status == 200 {
            let expected = http?.expectedContentLength ?? -1
            total = expected > 0 ? expected : 0
            skip = start
            completionHandler(.allow)
        } else {
            failure = APIError(message: "视频服务器错误 HTTP \(status)")
            completionHandler(.cancel)
            finish()
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask,
                    didReceive data: Data) {
        var chunk = data
        if skip > 0 {
            let drop = min(skip, Int64(chunk.count))
            chunk = chunk.dropFirst(Int(drop))
            skip -= drop
            if chunk.isEmpty { return }
        }
        let room = want - Int64(buffer.count)
        if room <= 0 { finish(); return }
        buffer.append(chunk.prefix(Int(room)))
        if Int64(buffer.count) >= want { finish() }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didCompleteWithError error: Error?) {
        // 满窗主动取消时 finish 已先行（finished 守卫）；未满窗的
        // 真网络错误抛给 rangeFetch 退避重试一次，无错误短读即 EOF。
        if let error, failure == nil, Int64(buffer.count) < want {
            failure = error
        }
        finish()
    }
}

/// 把 CENC 加密直链包装成本地 scheme，AVPlayer 按 Range 拉取时逐段解密。
/// 取流后先 prepare（拉头部解析 moov）验证可用，失败上层回退后端，
/// 不会把播不了的地址塞给播放器才报错。
final class HongguoStreamLoader: NSObject, AVAssetResourceLoaderDelegate {
    static let scheme = "veyra-local"
    private static let videoUA = "com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"

    private let stream: HGStream
    private let prepared: HGMediaCrypto.Prepared
    private let total: Int64
    private let headerRaw: HGBytes
    private let queue = DispatchQueue(label: "veyra.hongguo.loader")
    private let stateLock = NSLock()
    private var cancelled: Set<ObjectIdentifier> = []
    /// 强引用持有进行中的 loadingRequest：防 ObjectIdentifier 地址
    /// 复用导致新请求被误判取消、永不 finishLoading。
    private var active: [ObjectIdentifier: AVAssetResourceLoadingRequest] = [:]
    private var cacheStart: Int64 = -1
    private var cacheData: HGBytes = []

    private init(stream: HGStream, prepared: HGMediaCrypto.Prepared,
                 total: Int64, headerRaw: HGBytes,
                 seedStart: Int64 = -1, seedData: HGBytes = []) {
        self.stream = stream
        self.prepared = prepared
        self.total = total
        self.headerRaw = headerRaw
        self.cacheStart = seedStart
        self.cacheData = seedData
    }

    // 注册表保活 loader（resourceLoader.delegate 是弱引用）。
    private static var registry: [String: HongguoStreamLoader] = [:]
    private static var registryOrder: [String] = []
    private static let registryLock = NSLock()

    /// 验证直链可播并返回播放 URL。明文流也走 loader 代取（安卓
    /// RemoteVideo 同口径：恒带 VIDEO_UA+Referer），裸直链给
    /// AVPlayer 无头必被 CDN 403。prepare 末尾验 AVFoundation
    /// 可播性（轨道/时长），不过抛错让上层换候选——只验容器索引
    /// 时 HEVC profile/错 key 等拒绝全是终局黑屏、无回退。
    static func prepare(stream: HGStream) async throws -> URL {
        let first = try await rangeFetch(url: stream.url, start: 0,
                                         end: 256 * 1024 - 1)
        let total = first.total
        guard total > 0 else { throw APIError(message: "视频大小未知") }
        if stream.key == nil {
            let text = String(bytes: first.bytes, encoding: .isoLatin1) ?? ""
            if text.contains("encv") || text.contains("sinf") {
                throw APIError(message: "加密流缺少内容密钥")
            }
        }
        let headerEnd = try HGMediaCrypto.headerEnd(first: first.bytes,
                                                    total: total)
        var header = first.bytes
        if headerEnd > header.count {
            let rest = try await rangeFetch(
                url: stream.url, start: Int64(header.count),
                end: Int64(headerEnd) - 1)
            header.append(contentsOf: rest.bytes)
        }
        guard header.count >= headerEnd else {
            throw APIError(message: "视频索引短读")
        }
        header = Array(header[0..<headerEnd])
        let prepared = try HGMediaCrypto.prepare(data: header,
                                                 key: stream.key)
        if prepared.samples.contains(where: { $0.end > total }) {
            throw APIError(message: "视频样本超出资源大小")
        }
        // 探针 256KB 超出 moov 的部分就是首批样本字节：解密后作
        // loader 初始窗口缓存，验可播/首帧取数直接命中，不向 CDN
        // 重拉同一段（旧实现把余量直接丢弃、loader 从 headerEnd 重拉）。
        var seedStart: Int64 = -1
        var seedData: HGBytes = []
        if first.bytes.count > headerEnd {
            seedStart = Int64(headerEnd)
            seedData = HGMediaCrypto.decrypt(
                data: Array(first.bytes[headerEnd...]),
                start: Int64(headerEnd), key: stream.key,
                prepared: prepared)
        }
        let loader = HongguoStreamLoader(stream: stream, prepared: prepared,
                                         total: total, headerRaw: header,
                                         seedStart: seedStart,
                                         seedData: seedData)
        let token = UUID().uuidString
        registryLock.lock()
        registry[token] = loader
        registryOrder.append(token)
        while registryOrder.count > 32 {
            registry.removeValue(forKey: registryOrder.removeFirst())
        }
        registryLock.unlock()
        guard let url = URL(string: "\(scheme)://stream/\(token).mp4")
        else { throw APIError(message: "播放地址无效") }
        try await validatePlayable(url: url)
        return url
    }

    /// 建 asset 验轨道与时长（带超时）：AVF 拒的编码/残留 CENC/
    /// 错 key 解出的垃圾样本在这里现形，抛错换下一候选。
    private static func validatePlayable(url: URL) async throws {
        let asset = makeAsset(url: url)
        let ok = await withTaskGroup(of: Bool.self) { group in
            group.addTask {
                guard let tracks = try? await asset.loadTracks(
                    withMediaType: .video), !tracks.isEmpty,
                      let duration = try? await asset.load(.duration),
                      duration.seconds > 0 else { return false }
                return true
            }
            group.addTask {
                // moov 已在内存、首批样本已作种子缓存，loadTracks
                // 正常应在亚秒级返回；4s 还不出轨道基本是编码/key
                // 被拒，早抛错早换候选，不再干等 8s。
                try? await Task.sleep(nanoseconds: 4_000_000_000)
                return false
            }
            let first = await group.next() ?? false
            group.cancelAll()
            return first
        }
        if !ok { throw APIError(message: "该档位无法解码") }
    }

    /// 播放器建 asset 的统一入口：红果本地 scheme 挂解密 loader，
    /// 私密网关 scheme 挂 PrivateStreamLoader，其余原样。
    static func makeAsset(url: URL) -> AVURLAsset {
        if let privateAsset = PrivateStreamLoader.makeAsset(url: url) {
            return privateAsset
        }
        let asset = AVURLAsset(url: url)
        if url.scheme == scheme {
            let token = url.deletingPathExtension().lastPathComponent
            registryLock.lock()
            let loader = registry[token]
            if loader != nil, let at = registryOrder.firstIndex(of: token) {
                // LRU 触碰：正在播的 loader 不被 FIFO 淘汰中途断供。
                registryOrder.remove(at: at)
                registryOrder.append(token)
            }
            registryLock.unlock()
            if let loader {
                asset.resourceLoader.setDelegate(loader, queue: loader.queue)
            }
        }
        return asset
    }

    private static func rangeFetch(url: String, start: Int64,
                                   end: Int64) async throws
        -> (bytes: HGBytes, total: Int64) {
        // 恒带 Referer（安卓 RemoteVideo 播放路径同口径），网络抖动
        // 退避重试一次；确定性 HTTP 错误不重试风暴。
        var lastError: Error = APIError(message: "视频服务器无响应")
        for attempt in 0..<2 {
            do {
                return try await rangeFetchOnce(url: url, start: start,
                                                end: end)
            } catch let error as APIError {
                throw error
            } catch {
                lastError = error
                if attempt == 0 {
                    try? await Task.sleep(nanoseconds: 400_000_000)
                }
            }
        }
        throw lastError
    }
    private static func rangeFetchOnce(url: String, start: Int64,
                                       end: Int64) async throws
        -> (bytes: HGBytes, total: Int64) {
        guard let u = URL(string: url) else {
            throw APIError(message: "播放地址无效")
        }
        var req = URLRequest(url: u, timeoutInterval: 20)
        req.setValue(videoUA, forHTTPHeaderField: "User-Agent")
        req.setValue("https://novel.snssdk.com/",
                     forHTTPHeaderField: "Referer")
        req.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return try await HGRangeFetch(start: start,
                                      want: end - start + 1).run(req)
    }

    // MARK: AVAssetResourceLoaderDelegate
    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        shouldWaitForLoadingOfRequestedResource
            loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        if let info = loadingRequest.contentInformationRequest {
            info.contentType = "public.mpeg-4"
            info.contentLength = total
            info.isByteRangeAccessSupported = true
        }
        guard let dataRequest = loadingRequest.dataRequest else {
            loadingRequest.finishLoading()
            return true
        }
        let start = max(dataRequest.requestedOffset,
                        dataRequest.currentOffset)
        let length: Int64 = dataRequest.requestsAllDataToEndOfResource
            ? total - start
            : Int64(dataRequest.requestedLength)
                - (start - dataRequest.requestedOffset)
        let id = ObjectIdentifier(loadingRequest)
        stateLock.lock()
        active[id] = loadingRequest
        stateLock.unlock()
        Task {
            defer {
                stateLock.lock()
                active.removeValue(forKey: id)
                cancelled.remove(id)
                stateLock.unlock()
            }
            do {
                var offset = start
                var remaining = length
                while remaining > 0 {
                    if isCancelled(id) { return }
                    let take = min(remaining, 1024 * 1024)
                    let chunk = try await decryptedRange(
                        start: offset, length: take)
                    if chunk.isEmpty { break }
                    dataRequest.respond(with: Data(chunk))
                    offset += Int64(chunk.count)
                    remaining -= Int64(chunk.count)
                    if Int64(chunk.count) < take { break }
                }
                // 交付不足且非 EOF：报错让 AVF 重试/失败，截断报成功
                // 会拿到半截样本直接 failed（安卓空读抛 IOException）。
                if remaining > 0, offset < total {
                    loadingRequest.finishLoading(
                        with: APIError(message: "视频分段短读"))
                } else {
                    loadingRequest.finishLoading()
                }
            } catch {
                loadingRequest.finishLoading(with: error)
            }
        }
        return true
    }
    func resourceLoader(
        _ resourceLoader: AVAssetResourceLoader,
        didCancel loadingRequest: AVAssetResourceLoadingRequest) {
        stateLock.lock()
        cancelled.insert(ObjectIdentifier(loadingRequest))
        stateLock.unlock()
    }
    private func isCancelled(_ id: ObjectIdentifier) -> Bool {
        stateLock.lock(); defer { stateLock.unlock() }
        return cancelled.contains(id)
    }
    /// 拉一段并解密。窗口缓存：未命中时一次拉满 1MB 窗口（AVF 常按
    /// 小块顺序请求，逐块一个 HTTP Range RTT 是缓冲慢的来源），后续
    /// 顺序读直接命中缓存；与缓存部分重叠时只补缺口段拼接，prepare
    /// 种子余量/验可播已拉字节不重拉。请求本身 >1MB 时按请求长度拉。
    private func decryptedRange(start: Int64,
                                length: Int64) async throws -> HGBytes {
        let end = min(total, start + length)
        if start >= end { return [] }
        stateLock.lock()
        let cachedStart = cacheStart
        let cachedData = cacheData
        stateLock.unlock()
        let cachedEnd = cachedStart >= 0
            ? cachedStart + Int64(cachedData.count) : -1
        if cachedStart >= 0, start >= cachedStart, end <= cachedEnd {
            let lo = Int(start - cachedStart)
            let hi = Int(end - cachedStart)
            return Array(cachedData[lo..<hi])
        }
        let windowEnd = min(total, max(end, start + 1024 * 1024))
        var window = HGBytes(repeating: 0, count: Int(windowEnd - start))
        var cursor = start
        while cursor < windowEnd {
            if cachedStart >= 0, cursor >= cachedStart, cursor < cachedEnd {
                let takeEnd = min(windowEnd, cachedEnd)
                window.replaceSubrange(
                    Int(cursor - start)..<Int(takeEnd - start),
                    with: Array(cachedData[Int(cursor - cachedStart)..<Int(takeEnd - cachedStart)]))
                cursor = takeEnd
            } else {
                let gapEnd = cachedStart > cursor
                    ? min(windowEnd, cachedStart) : windowEnd
                let segment = try await fetchDecrypted(start: cursor,
                                                       end: gapEnd)
                if segment.isEmpty { break }
                let wlo = Int(cursor - start)
                window.replaceSubrange(wlo..<(wlo + segment.count),
                                       with: segment)
                cursor += Int64(segment.count)
            }
        }
        window = Array(window[0..<Int(cursor - start)])
        stateLock.lock()
        cacheStart = start
        cacheData = window
        stateLock.unlock()
        return Array(window[0..<min(window.count, Int(end - start))])
    }

    /// 拉 [start, end) 原始字节并解密：头部命中内存，CDN 短读补齐
    /// 到请求长度（真 EOF 除外），截断流报成功会让 AVPlayer 拿到
    /// 半截样本直接 failed。
    private func fetchDecrypted(start: Int64,
                                end: Int64) async throws -> HGBytes {
        var raw: HGBytes
        if end <= Int64(headerRaw.count) {
            raw = Array(headerRaw[Int(start)..<Int(end)])
        } else if start < Int64(headerRaw.count) {
            let rest = try await Self.rangeFetch(
                url: stream.url, start: Int64(headerRaw.count),
                end: end - 1)
            raw = Array(headerRaw[Int(start)...]) + rest.bytes
        } else {
            raw = try await Self.rangeFetch(url: stream.url, start: start,
                                            end: end - 1).bytes
        }
        while Int64(raw.count) < end - start {
            let more = try await Self.rangeFetch(
                url: stream.url, start: start + Int64(raw.count),
                end: end - 1)
            if more.bytes.isEmpty { break }
            raw.append(contentsOf: more.bytes)
        }
        if Int64(raw.count) > end - start {
            raw = Array(raw[0..<Int(end - start)])
        }
        return HGMediaCrypto.decrypt(data: raw, start: start,
                                     key: stream.key,
                                     prepared: prepared)
    }
}

// MARK: 本地目录链（首页/榜单/题材/搜索/联想，安卓 HongguoRepository 同源）
// 此前 iOS 红果首页/搜索/联想全走后端，本地优先只做了详情+取流——关后端
// 首页啥都加载不出来（Gy 2026-12-20 实测）。现按安卓同链本地出：
// 官网分类页/榜单页/题材页 _ROUTER_DATA 解析 + 联想接口 + App 签名搜索。
extension HongguoLocal {
    private static let site = "https://hongguoduanju.com"
    private static let webUA = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36"

    private static func webText(_ url: String) async -> String? {
        await httpText(url: url, method: "GET",
                       headers: [("User-Agent", webUA),
                                 ("Referer", site + "/"),
                                 ("Accept-Language", "zh-CN,zh;q=0.9")],
                       body: nil, timeout: 20)
    }
    /// _ROUTER_DATA JSON 提取（安卓 ContentRepository.extractRouter 同算法）
    private static func routerData(_ html: String) -> JSONDict? {
        guard let marker = html.range(of: "_ROUTER_DATA"),
              let brace = html.range(of: "{", range: marker.upperBound..<html.endIndex)
        else { return nil }
        var depth = 0, quoted = false, escaped = false
        var idx = brace.lowerBound
        while idx < html.endIndex {
            let c = html[idx]
            if quoted {
                if escaped { escaped = false }
                else if c == "\\" { escaped = true }
                else if c == "\"" { quoted = false }
            } else if c == "\"" { quoted = true }
            else if c == "{" || c == "[" { depth += 1 }
            else if c == "}" || c == "]" {
                depth -= 1
                if depth == 0 {
                    let json = String(html[brace.lowerBound...idx])
                    guard let data = json.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: data)
                    else { return nil }
                    return (obj as? JSONDict)?.dict("loaderData")
                }
            }
            idx = html.index(after: idx)
        }
        return nil
    }
    private static func cleanCover(_ s: String) -> String {
        var v = s.replacingOccurrences(of: "\\/", with: "/")
            .replacingOccurrences(of: "&amp;", with: "&")
        if v.hasPrefix("//") { v = "https:" + v }
        return v
    }
    private static func cardItem(_ row: JSONDict, category: String) -> Item? {
        let o = row["video_data"] as? JSONDict ?? row
        let id = o.str("series_id")
        let title = [o.str("series_name"), o.str("series_title"), row.str("name")]
            .first { !$0.isEmpty } ?? ""
        guard isNumericId(id), !title.isEmpty else { return nil }
        var item = Item(id: id, title: title,
                        cover: cleanCover(o.str("series_cover")))
        item.description = o.str("series_intro")
        let count = o.int("episode_cnt") > 0 ? o.int("episode_cnt")
            : o.dict("series_episode_info").int("episode_cnt")
        item.episodeCount = count
        item.badge = o.str("episode_right_text").isEmpty
            ? (count > 0 ? "全 \(count) 集" : "") : o.str("episode_right_text")
        item.score = o.dbl("rating") > 0
            ? String(format: "%.1f", o.dbl("rating")) : ""
        item.type = category
        item.tags = o.arr("tags").compactMap {
            let n = $0.str("name"); return n.isEmpty ? nil : n
        }
        if item.tags.isEmpty { item.tags = o.strArr("tags") }
        item.seasonIndex = o.int("season_index") > 0
            ? o.int("season_index") : o.int("seasonIndex")
        item.albumId = o.str("related_album_id").isEmpty
            ? o.str("album_id") : o.str("related_album_id")
        item.episodeLabel = item.badge
        // 预约排期：subscribe_items 可能挂行上也可能在 video_data 里
        let schedRow = ScheduleParse.from(row)
        let schedVideo = ScheduleParse.from(o)
        item.schedulePublishTime = schedRow.time > 0
            ? schedRow.time : schedVideo.time
        item.subInfo = schedRow.info.isEmpty ? schedVideo.info : schedRow.info
        item.subscribeNum = schedRow.num > 0 ? schedRow.num : schedVideo.num
        item.upcoming = count == 0 && o.int("accessible_episode_cnt") == 0
            && (item.badge.contains("待上线") || item.schedulePublishTime > 0)
        if item.upcoming, item.badge.isEmpty { item.badge = "待上线" }
        return item
    }
    private static func dedup(_ items: [Item]) -> [Item] {
        var out: [Item] = []
        var slot: [String: Int] = [:]
        for item in items {
            if let at = slot[item.id] {
                if out[at].schedulePublishTime == 0 {
                    out[at].schedulePublishTime = item.schedulePublishTime
                }
                if out[at].subInfo.isEmpty { out[at].subInfo = item.subInfo }
                if out[at].subscribeNum == 0 {
                    out[at].subscribeNum = item.subscribeNum
                }
                if out[at].seasonIndex == 0 {
                    out[at].seasonIndex = item.seasonIndex
                }
                if out[at].albumId.isEmpty { out[at].albumId = item.albumId }
                continue
            }
            slot[item.id] = out.count
            out.append(item)
        }
        return out
    }
    /// 分类墙一页：short=官网分类推荐流，comic=漫剧榜，genre slug=题材页，
    /// board slug=四榜（hot-drama/hot-real-drama/hot-comic-drama/hot-ai-drama）。
    static func catalog(kind: String, slug: String, page: Int) async
        -> (items: [Item], next: Int?)? {
        if kind == "genre" {
            let parts = slug.split(separator: ":", maxSplits: 1).map(String.init)
            guard parts.count == 2 else {
                return nil
            }
            // 防御剥重复前缀：旧版 genreTags 双重前缀 short:short:xxx
            // （selector_item_id 已带前缀又拼一层）落盘/缓存后仍会
            // 传进来，parts[1] 带冒号拼进 URL 必空页、刷剧整页空白。
            var bare = parts[1]
            while bare.hasPrefix("short:") || bare.hasPrefix("comic:") {
                bare = String(bare.dropFirst(6)) // short:/comic: 均 6 字符
            }
            guard Self.isValidGenreSlug(bare) else {
                return nil
            }
            let route = parts[0] == "comic" ? "comic-drama" : "real-drama"
            guard let got = await genrePage(path: route + "/" + bare,
                                            category: parts[0], page: page)
            else { return nil }
            return (got.items, got.next)
        }
        if kind == "board" {
            return await rankPage(board: slug, page: page)
        }
        if kind == "comic" {
            return await rankPage(board: "hot-comic-drama", page: page)
        }
        let url = site + "/category?tab=1&sort_type=1"
            + (page > 1 ? "&page=\(page)" : "")
        guard let html = await webText(url), let loader = routerData(html)
        else { return nil }
        let section = loader["category_page"] as? JSONDict
            ?? loader["category_$"] as? JSONDict
        guard let section else { return nil }
        var rows = section.arr("recommendList")
        if rows.isEmpty {
            rows = section.dict("categoryData").arr("recommendList")
        }
        let items = dedup(rows.compactMap { cardItem($0, category: "short") })
        guard !items.isEmpty else { return nil }
        let total = section.dict("pagination").int("totalPages")
        let next = page < min(total > 0 ? total : 100, 100) ? page + 1 : nil
        return (items, next)
    }
    /// 刷剧随机池专用：题材一页 + 总页数（安卓 genres.listing 回
    /// totalPages，随机跳页必须先知道边界，盲跳 2...50 越界 404 后
    /// 再走后端兜底等 30 秒正是刷剧准备久的根因）。本地直连，
    /// 不问后端；slug 形态与 catalog genre 同（type:bare）。
    static func genrePoolPage(slug: String, page: Int)
        async -> (items: [Item], totalPages: Int)? {
        let parts = slug.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2 else { return nil }
        var bare = parts[1]
        while bare.hasPrefix("short:") || bare.hasPrefix("comic:") {
            bare = String(bare.dropFirst(6))
        }
        guard isValidGenreSlug(bare) else { return nil }
        let route = parts[0] == "comic" ? "comic-drama" : "real-drama"
        guard let got = await genrePage(path: route + "/" + bare,
                                        category: parts[0], page: page)
        else { return nil }
        return (got.items, got.totalPages)
    }
    private static func genrePage(path: String, category: String, page: Int)
        async -> (items: [Item], next: Int?, totalPages: Int)? {
        let url = site + "/category/" + path + (page > 1 ? "?page=\(page)" : "")
        guard let html = await webText(url), let loader = routerData(html)
        else { return nil }
        for value in loader.values {
            guard let section = value as? JSONDict,
                  section["recommendList"] != nil,
                  section["selectorList"] != nil else { continue }
            let items = dedup(section.arr("recommendList")
                .compactMap { cardItem($0, category: category) })
            guard !items.isEmpty else { return nil }
            let total = section.dict("pagination").int("totalPages")
            return (items, page < min(total > 0 ? total : page, 100)
                    ? page + 1 : nil, max(1, total))
        }
        return nil
    }
    /// 榜单 DOM 里每张卡指标行有「9.5分」评分，按 rank-title-{id}
    /// 分段后取段内第一个整段匹配的评分文本。
    private static func rankDomScores(_ html: String) -> [String: String] {
        var out: [String: String] = [:]
        let parts = html.components(separatedBy: "rank-title-")
        for part in parts.dropFirst() {
            let id = String(part.prefix(while: { $0.isNumber }))
            guard !id.isEmpty, out[id] == nil else { continue }
            let chunk = String(part.prefix(4000))
            if let r = chunk.range(of: #">([0-9]+(?:\.[0-9]+)?)分<"#,
                                   options: .regularExpression) {
                out[id] = String(chunk[r].dropFirst().dropLast(2))
            }
        }
        return out
    }
    private static func rankPage(board: String, page: Int) async
        -> (items: [Item], next: Int?)? {
        let url = site + "/rank/" + board + (page > 1 ? "?page=\(page)" : "")
        guard let html = await webText(url), let loader = routerData(html)
        else { return nil }
        for value in loader.values {
            guard let section = value as? JSONDict else { continue }
            let content = section.dict("content")
            let rows = content.arr("rankList")
            if rows.isEmpty { continue }
            var items: [Item] = []
            let domScores = Self.rankDomScores(html) // 整页只算一次，别每行重扫整页 HTML
            for row in rows {
                let id = row.str("seriesId").isEmpty
                    ? row.str("id") : row.str("seriesId")
                guard isNumericId(id), !row.str("title").isEmpty else { continue }
                var item = Item(id: id, title: row.str("title"),
                                cover: cleanCover(row.str("cover")))
                item.description = row.str("description")
                // 评分：rankList 行字段优先，缺失时从榜单 DOM 指标行
                // 「9.5分」按 seriesId 对应抓（官网实测有评分，317 漏解析）
                let rating = (row["rating"] as? NSNumber)?.doubleValue ?? 0
                item.score = rating > 0
                    ? String(format: "%.1f", rating)
                    : (row.str("score").hasSuffix("分")
                        ? String(row.str("score").dropLast())
                        : domScores[id] ?? "")
                item.badge = row.str("heatText").isEmpty
                    ? row.str("primaryMetricText") : row.str("heatText")
                item.type = board
                item.tags = row.strArr("tags")
                items.append(item)
            }
            items = dedup(items)
            guard !items.isEmpty else { return nil }
            let total = content.dict("pagination").int("totalPages")
            // 榜单固定 5 页，之后接分类流由上层翻页续排（安卓同口径：
            // 第 5 页仍报有下一页，page>5 时 catalog 走分类流）
            if page > 5 {
                return await catalog(kind: board.contains("comic")
                                     || board.contains("ai") ? "genre" : "short",
                                     slug: "comic:ai", page: page - 5)
            }
            return (items, page + 1)
        }
        return nil
    }
    /// 首页三段：轮播=四榜各取前 2 去重满 6（安卓 boardFeatured），
    /// 推荐=短剧分类流，最新=漫剧榜。
    static func homeSections() async
        -> (slides: [Item], recommend: [Item], newest: [Item])? {
        async let shorts = catalog(kind: "short", slug: "", page: 1)
        async let comics = catalog(kind: "comic", slug: "", page: 1)
        let boards = ["hot-drama", "hot-comic-drama",
                      "hot-real-drama", "hot-ai-drama"]
        var boardItems: [[Item]] = []
        await withTaskGroup(of: (Int, [Item]).self) { group in
            for (i, board) in boards.enumerated() {
                group.addTask {
                    (i, await rankPage(board: board, page: 1)?.items ?? [])
                }
            }
            var collected: [Int: [Item]] = [:]
            for await (i, items) in group { collected[i] = items }
            boardItems = boards.indices.map { collected[$0] ?? [] }
        }
        let rec = await shorts?.items ?? []
        let newest = await comics?.items ?? []
        guard !rec.isEmpty || !newest.isEmpty else { return nil }
        var slides: [Item] = []
        var seen = Set<String>()
        for items in boardItems {
            var taken = 0
            for item in items.prefix(6)
            where taken < 2 && slides.count < 6 && seen.insert(item.id).inserted {
                slides.append(item); taken += 1
            }
        }
        for item in rec where slides.count < 6 && seen.insert(item.id).inserted {
            slides.append(item)
        }
        return (slides, rec, newest)
    }
    /// 题材 slug 校验（Go cgReSlug ^[a-z0-9-]{1,80}$ 同口径）
    private static func isValidGenreSlug(_ slug: String) -> Bool {
        !slug.isEmpty && slug.count <= 80 && slug.allSatisfy {
            ($0 >= "a" && $0 <= "z") || ($0 >= "0" && $0 <= "9") || $0 == "-"
        }
    }
    /// 题材标签（照 Go server/go/content.go cgParseTags：real-drama +
    /// comic-drama 两页 selector row_id=1；selector_item_id 站方已带
    /// short:/comic: 前缀，先剥一层再拼 type:slug——旧版没剥拼成
    /// short:short:xxx，genre 页 URL 带冒号必空、刷剧随机池全空空白；
    /// slug 过正则、category_json_ids 非空才收，name 兜底
    /// selector_item_name，与 Go 逐项对齐）
    static func genreTags() async -> [CategoryTag] {
        // 10 分钟内存缓存（安卓 TAGS_TTL）：刷剧/分类反复进不再重拉两页
        let now = Date().timeIntervalSince1970
        if !genreTagsCache.isEmpty, now - genreTagsAt < 600 {
            return genreTagsCache
        }
        // 短剧/漫剧两页并行拉（旧版串行，慢网时准备时间翻倍）
        var byType: [String: [CategoryTag]] = [:]
        await withTaskGroup(of: (String, [CategoryTag]).self) { group in
            for (type, route) in [("short", "real-drama"),
                                  ("comic", "comic-drama")] {
                group.addTask { (type, await genreTagsPage(type: type, route: route)) }
            }
            for await (type, tags) in group { byType[type] = tags }
        }
        let out = (byType["short"] ?? []) + (byType["comic"] ?? [])
        if !out.isEmpty {
            genreTagsCache = out
            genreTagsAt = now
        }
        return out
    }
    private static func genreTagsPage(type: String, route: String)
        async -> [CategoryTag] {
        guard let html = await webText(site + "/category/" + route),
              let loader = routerData(html) else {
            return []
        }
        var out: [CategoryTag] = []
        var seen = Set<String>()
        var dropped = 0
        for value in loader.values {
            guard let section = value as? JSONDict,
                  section["selectorList"] != nil else { continue }
            for row in section.arr("selectorList") where row.int("row_id") == 1 {
                for entry in row.arr("items") {
                    var slug = entry.str("selector_item_id")
                    if slug.hasPrefix("short:") || slug.hasPrefix("comic:") {
                        slug = String(slug.dropFirst(6))
                    }
                    var name = entry.str("show_name")
                    if name.isEmpty { name = entry.str("selector_item_name") }
                    let ids = entry["category_json_ids"] as? [Any]
                    guard isValidGenreSlug(slug), !name.isEmpty,
                          !(ids?.isEmpty ?? true),
                          seen.insert(slug).inserted else {
                        dropped += 1
                        continue
                    }
                    out.append(CategoryTag(["slug": type + ":" + slug,
                                            "name": name, "group": type]))
                }
            }
        }
        return out
    }
    /// 联想（官网 incent_resource/suggestion 单请求，安卓 suggestionItemsSingle）
    static func suggest(_ q: String) async -> [Item] {
        let enc = q.addingPercentEncoding(
            withAllowedCharacters: .urlQueryAllowed) ?? q
        guard let text = await webText(
            site + "/incent_resource/suggestion?app_id=8662&query=" + enc),
              let json = parseJSON(text) else { return [] }
        var rows = json.arr("suggest_list")
        if rows.isEmpty { rows = json.arr("suggestionList") }
        var items: [Item] = []
        for row in rows {
            if let item = cardItem(row, category: "short") {
                items.append(item)
            } else if !row.str("name").isEmpty {
                // 未上线项 video_data 为空只有剧名：以剧名作 id 占位，
                // 点进去走搜索同名（与后端联想同形态）
                items.append(Item(id: "", title: row.str("name"), cover: ""))
            }
        }
        // subscribe_items 也可能与 suggest_list 并列挂在顶层，按 id 贴回
        for sub in json.arr("subscribe_items") {
            let subId = [sub.str("book_id"), sub.str("series_id"),
                         sub.str("id"), sub.str("keyword")]
                .first { !$0.isEmpty } ?? ""
            guard !subId.isEmpty,
                  let at = items.firstIndex(where: { $0.id == subId })
            else { continue }
            let sched = ScheduleParse.from(["subscribe_items": [sub]])
            if items[at].schedulePublishTime == 0 {
                items[at].schedulePublishTime = sched.time
            }
            if items[at].subInfo.isEmpty { items[at].subInfo = sched.info }
            if items[at].subscribeNum == 0 {
                items[at].subscribeNum = sched.num
            }
            if items[at].schedulePublishTime > 0,
               items[at].episodeCount == 0 {
                items[at].upcoming = true
                if items[at].badge.isEmpty { items[at].badge = "待上线" }
            }
        }
        return dedup(items.filter { !$0.id.isEmpty })
            + items.filter { $0.id.isEmpty }
    }
    /// App 签名搜索（安卓 ContentRepository.appSearch：search/tab/v，
    /// 短剧+漫剧两 tab 合并；签名身份与详情同一套）
    static func search(_ keyword: String) async -> [Item]? {
        var all: [Item] = []
        for tabType in [11, 19] {
            if let items = await appSearch(keyword, tabType: tabType) {
                all += items
            }
        }
        let merged = dedup(all)
        return merged.isEmpty ? nil : merged
    }
    private static func appSearch(_ keyword: String, tabType: Int) async
        -> [Item]? {
        guard let device = await identity() else { return nil }
        var values = detailValues(device)
        for (k, v) in [("query", keyword), ("count", "20"), ("offset", "0"),
                       ("tab_type", String(tabType)),
                       ("bookshelf_search_plan", "4"),
                       ("use_correct", "true"), ("user_is_login", "0")] {
            HongguoV5.setParam(&values, k, v)
        }
        let now = nowMs()
        for host in hosts {
            guard let signed = HongguoV5.sign(
                base: host + "/reading/bookapi/search/tab/v",
                values: values, body: nil, nowMs: now) else { continue }
            let headers = signed.headers
            guard let text = await httpText(url: signed.url, method: "GET",
                                            headers: headers, body: nil,
                                            timeout: 20),
                  let json = parseJSON(text),
                  json.int("code") == 0 else { continue }
            var tabs = json.arr("search_tabs")
            if tabs.isEmpty { tabs = json.dict("data").arr("search_tabs") }
            guard let tab = tabs.first(where: { $0.int("tab_type") == tabType })
            else { continue }
            var items: [Item] = []
            for cell in tab.arr("data") {
                var cells = [cell]
                if let lynx = parseJSON(cell.str("lynx_data")) {
                    cells += lynx.arr("cell_data")
                }
                for row in cells {
                    guard let video = row.arr("video_data").first else { continue }
                    let id = video.str("series_id").isEmpty
                        ? (row.str("book_id").isEmpty
                           ? row.str("search_result_id") : row.str("book_id"))
                        : video.str("series_id")
                    let title = row.dict("search_high_light")
                        .dict("title").str("text").isEmpty
                        ? (video.str("title").isEmpty
                           ? row.str("cell_name") : video.str("title"))
                        : row.dict("search_high_light").dict("title").str("text")
                    guard isNumericId(id), !title.isEmpty else { continue }
                    var item = Item(
                        id: id, title: title,
                        cover: cleanCover(video.str("cover").isEmpty
                                          ? video.str("cover_url")
                                          : video.str("cover")))
                    item.description = video.str("video_desc")
                    let count = video.int("episode_cnt")
                    item.episodeCount = count
                    item.badge = count > 0 ? "全 \(count) 集"
                        : video.str("rec_text")
                    item.tags = video.str("sub_title").isEmpty
                        ? [] : [video.str("sub_title")]
                    item.seasonIndex = video.int("season_index")
                    item.albumId = video.str("related_album_id").isEmpty
                        ? video.str("album_id")
                        : video.str("related_album_id")
                    item.episodeLabel = item.badge
                    // 预约排期：subscribe_items 可能挂 cell/row/video 任一层
                    for container in [cell, row, video] {
                        let sched = ScheduleParse.from(container)
                        if item.schedulePublishTime == 0 {
                            item.schedulePublishTime = sched.time
                        }
                        if item.subInfo.isEmpty { item.subInfo = sched.info }
                        if item.subscribeNum == 0 {
                            item.subscribeNum = sched.num
                        }
                    }
                    // 待上线（content_type 1007 / disable_play / 有排期
                    // 且无集数）：标 upcoming 走预约，不当可播卡
                    item.upcoming = video.int("content_type") == 1007
                        || video.bool("disable_play")
                        || (item.schedulePublishTime > 0 && count == 0)
                    if item.upcoming, item.badge.isEmpty {
                        item.badge = "待上线"
                    }
                    items.append(item)
                }
            }
            return dedup(items)
        }
        return nil
    }

    /// 预约排期刷新（370 本地化，新增逻辑不碰冻结的身份/详情/取流口径）：
    /// multi-detail book_id（逗号批量 ≤20）+ book_type=2，data[] 每行
    /// schedule_publish_time 是渠道 JSON 取 8662。签名/身份复用现有
    /// 本地通道（detailValues + sign GET，同 appSearch），不经后端。
    /// 返回 [id: (time, info, num, chapters)]，失败返回空表，
    /// 调用方保持旧排期、不误判上线。
    static func scheduleInfo(_ ids: [String])
        async -> [String: (time: Double, info: String, num: Int,
                           chapters: Int)] {
        var out: [String: (time: Double, info: String, num: Int,
                           chapters: Int)] = [:]
        var wanted: [String] = []
        for id in ids where isNumericId(id) && !wanted.contains(id) {
            wanted.append(id)
        }
        guard !wanted.isEmpty, let device = await identity() else {
            return out
        }
        var at = 0
        while at < wanted.count {
            let batch = Array(wanted[at..<min(at + 20, wanted.count)])
            at += batch.count
            var values = detailValues(device)
            HongguoV5.setParam(&values, "book_id",
                               batch.joined(separator: ","))
            HongguoV5.setParam(&values, "book_type", "2")
            for host in hosts {
                guard let signed = HongguoV5.sign(
                    base: host + "/reading/bookapi/multi-detail/v1/",
                    values: values, body: nil, nowMs: nowMs())
                else { continue }
                var headers = signed.headers
                headers.append(("User-Agent",
                                "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"))
                headers.append(("Accept", "application/json"))
                headers.append(("x-ss-dp", "8662"))
                headers.append(("lc", "101"))
                guard let text = await httpText(
                    url: signed.url, method: "GET", headers: headers,
                    body: nil, timeout: 15),
                      let json = parseJSON(text),
                      json.int("code") == 0 else { continue }
                for row in json.arr("data") {
                    let id = [row.str("book_id"), row.str("series_id"),
                              row.str("id")]
                        .first { !$0.isEmpty } ?? ""
                    guard isNumericId(id) else { continue }
                    let sched = ScheduleParse.from(row)
                    let chapters = row.int("total_chapter_num") > 0
                        ? row.int("total_chapter_num")
                        : (row.int("chapter_number") > 0
                           ? row.int("chapter_number")
                           : row.int("final_chapter_number"))
                    out[id] = (sched.time, sched.info, sched.num, chapters)
                }
                break
            }
        }
        return out
    }
}


extension HongguoLocal {
    // MARK: 弹幕/评论本地直连（照安卓 HongguoApi.danmaku/comments+
    // readComments 原样，不走后端；此前 iOS 自原生首发就走后端
    // /api/web/hongguo/*，关后端即加载不出）
    private static func readComments(episodeId: String,
                                     payload: [String: Any],
                                     source: Int,
                                     channel: Int) async -> [String: Any]? {
        guard let device = await identity(),
              let bodyData = try? JSONSerialization.data(withJSONObject: payload)
        else { return nil }
        let body = [UInt8](bodyData)
        var values = HongguoV5.device
        for key in ["version_code", "manifest_version_code",
                    "update_version_code", "pv_player"] {
            HongguoV5.setParam(&values, key, "74332")
        }
        HongguoV5.setParam(&values, "version_name", "7.4.3.32")
        HongguoV5.setParam(&values, "iid", device.iid)
        HongguoV5.setParam(&values, "device_id", device.deviceId)
        // signComments=真机布局 signPlayback（layoutVeyra）
        guard let signed = HongguoV5.signPlayback(
            base: "https://api5-normal-sinfonlineb.fqnovel.com"
                + "/novel/commentapi/comment/list/\(episodeId)/v1/",
            values: values, body: body, nowMs: nowMs(),
            layout: HongguoV5.layoutVeyra) else { return nil }
        var headers: [(String, String)] = [
            ("User-Agent", "com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"),
            ("Accept", "application/json"),
            ("Content-Type", "application/json; charset=utf-8"),
            ("Comment-Source", String(source)),
            ("Server-Channel", String(channel)),
            ("x-ss-stub", hgHexText(hgMD5(body)).uppercased())]
        headers.append(contentsOf: signed.headers)
        let text = await httpText(url: signed.url, method: "POST",
                                  headers: headers, body: bodyData,
                                  timeout: 15)
        guard let json = parseJSON(text),
              (json["code"] as? NSNumber)?.intValue == 0 else {
            return nil
        }
        return json
    }

    private static func commentRows(_ root: [String: Any])
        -> (data: [String: Any], rows: [[String: Any]]) {
        let data = root["data"] as? [String: Any] ?? [:]
        let rows = (data["data_list"] as? [[String: Any]]) ?? []
        return (data, rows)
    }

    static func danmaku(seriesId: String, episodeId: String,
                        startMS: Int, durationMS: Int) async -> [String: Any]? {
        let start = max(0, startMS)
        let duration = durationMS <= start ? start + 60_000 : durationMS
        let payload: [String: Any] = [
            "comment_source": 601, "server_channel": 1000,
            "group_id": episodeId, "group_type": 30,
            "comment_type": 20, "sort": 1, "count": 90, "cursor": "",
            "aid": 8662, "compliance_status": 0,
            "business_param": ["book_id": seriesId,
                               "start_offset_time": start,
                               "playlet_item_duration": duration,
                               "need_danmaku_guide_type": [1, 3, 4, 2]]]
        guard let root = await readComments(episodeId: episodeId,
                                            payload: payload,
                                            source: 601, channel: 1000)
        else { return nil }
        let (data, rows) = commentRows(root)
        let extra = data["extra"] as? [String: Any]
        // 数字字段容错：上游 offset_time/next/status 可能是字符串，
        // 安卓 optLong/optInt 两吃，iOS 只认 NSNumber 会整批过滤掉
        // （评论通、弹幕无的嫌疑之一）。统一走 intValue 容错。
        func num(_ v: Any?) -> Int? {
            if let n = v as? NSNumber { return n.intValue }
            if let s = v as? String { return Int(s) }
            return nil
        }
        var next = num(extra?["next_query_danmaku_list_time"]) ?? duration
        if next <= start { next = duration }
        let end = min(next, duration)
        var items: [[String: Any]] = []
        var seen = Set<String>()
        // 303 过滤原因计数：rows 有而 items 空时直接看出卡在哪
        // 一关（结构/status/时间窗/文本/id），不再靠猜。
        var dropStruct = 0, dropStatus = 0, dropTime = 0, dropText = 0
        for wrapper in rows.prefix(300) {
            guard let comment = wrapper["comment"] as? [String: Any],
                  let common = comment["common"] as? [String: Any],
                  let expand = comment["expand"] as? [String: Any]
            else { dropStruct += 1; continue }
            guard num(common["status"]) == 1
            else { dropStatus += 1; continue }
            let time = num(expand["offset_time"]) ?? -1
            if time < start || time >= end { dropTime += 1; continue }
            let content = common["content"] as? [String: Any]
            let text = ((content?["text"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let id = idString(comment["comment_id"])
            if text.isEmpty || id.isEmpty || seen.contains(id) {
                dropText += 1; continue
            }
            seen.insert(id)
            items.append(["id": id, "text": text, "timeMS": time])
            if items.count >= 90 { break }
        }
        return ["items": items, "nextMS": end, "durationMS": duration]
    }

    static func comments(seriesId: String, episodeId: String,
                         cursor: String) async -> [String: Any]? {
        let payload: [String: Any] = [
            "comment_source": 4, "server_channel": 18,
            "group_id": episodeId, "group_type": 30,
            "comment_type": 4, "sort": 1, "need_count": true,
            "count": 20, "cursor": cursor, "aid": 8662,
            "compliance_status": 0,
            "business_param": ["book_id": seriesId, "req_type": 0]]
        guard let root = await readComments(episodeId: episodeId,
                                            payload: payload,
                                            source: 4, channel: 18)
        else { return nil }
        let (data, rows) = commentRows(root)
        let info = data["common_list_info"] as? [String: Any]
        var items: [[String: Any]] = []
        var seen = Set<String>()
        for wrapper in rows.prefix(100) {
            guard let comment = wrapper["comment"] as? [String: Any],
                  let common = comment["common"] as? [String: Any],
                  (common["status"] as? NSNumber)?.intValue == 1
            else { continue }
            let content = common["content"] as? [String: Any]
            let text = ((content?["text"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let id = idString(comment["comment_id"])
            if text.isEmpty || id.isEmpty || seen.contains(id) { continue }
            seen.insert(id)
            let user = common["user_info"] as? [String: Any]
            let base = user?["base_info"] as? [String: Any]
            var avatar = (base?["user_avatar"] as? String) ?? ""
            if !avatar.hasPrefix("https://") { avatar = "" }
            let stats = comment["statistics"] as? [String: Any]
            let likes = (stats?["digg_count"] as? NSNumber)?.intValue
                ?? (stats?["like_count"] as? NSNumber)?.intValue
                ?? max(0, (common["digg_count"] as? NSNumber)?.intValue ?? 0)
            items.append([
                "id": id,
                "author": (base?["user_name"] as? String) ?? "",
                "avatar": avatar,
                "content": String(text.prefix(2000)),
                "created": (common["create_timestamp"] as? NSNumber)?
                    .intValue ?? 0,
                "likes": likes])
        }
        let next = (info?["cursor"] as? String) ?? ""
        let more = ((info?["has_more"] as? NSNumber)?.boolValue ?? false)
            && !next.isEmpty && next != cursor
        return ["items": items, "nextCursor": more ? next : "",
                "hasMore": more,
                "total": (info?["total"] as? NSNumber)?.intValue ?? 0]
    }
}

#endif
