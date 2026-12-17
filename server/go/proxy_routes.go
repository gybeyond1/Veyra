package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 黄果匿名转发代理：Webview 的 <img>/播放器带不了 Authorization，故匿名。
var (
	huangguoHosts = []string{
		"huangguoai.io", "huangguo.tv", "hg.tv", "video.225600.xyz",
		"eng.cejiangping.cn", "shi.woyigou365.com",
	}
	mediaPathRE = regexp.MustCompile(`(?i)\.(m3u8|ts|mp4|m4s|flv|key|jpg|jpeg|png|webp|gif|avif)(\?|#|$)|(?:hls|vod|live|media|segment|index)/`)
)

// proxyCache 简易 LRU（条数上限 + 容量预算）
type proxyCacheEntry struct {
	Body  []byte
	CType string
	At    int64
}

var (
	proxyCache      = map[string]*proxyCacheEntry{}
	proxyCacheMu    = &sync.Mutex{}
	proxyCacheCount = 200
	proxyCacheBytes = 96 << 20
	proxyCacheSize  int
)

func cacheGet(k string) *proxyCacheEntry {
	proxyCacheMu.Lock()
	defer proxyCacheMu.Unlock()
	e := proxyCache[k]
	if e != nil && nowMs()-e.At > cacheTTL(k) {
		delete(proxyCache, k)
		return nil
	}
	return e
}
func cachePut(k string, e *proxyCacheEntry) {
	proxyCacheMu.Lock()
	defer proxyCacheMu.Unlock()
	e.At = nowMs()
	if old := proxyCache[k]; old != nil {
		proxyCacheSize -= len(old.Body)
	}
	proxyCache[k] = e
	proxyCacheSize += len(e.Body)
	for len(proxyCache) > proxyCacheCount || proxyCacheSize > proxyCacheBytes {
		var oldest string
		var ot int64 = 1 << 62
		for key, v := range proxyCache {
			if v.At < ot {
				ot = v.At
				oldest = key
			}
		}
		if oldest == "" {
			break
		}
		proxyCacheSize -= len(proxyCache[oldest].Body)
		delete(proxyCache, oldest)
	}
}
func cacheTTL(k string) int64 {
	lower := strings.ToLower(k)
	switch {
	case strings.Contains(lower, ".m3u8"):
		return 30_000
	case strings.Contains(lower, ".html"):
		return 60_000
	case strings.Contains(lower, ".jpg"), strings.Contains(lower, ".png"), strings.Contains(lower, ".webp"):
		return 24 * 3600 * 1000
	}
	return 0
}

func huangguoHostAllowed(host string) bool {
	h := strings.ToLower(host)
	for _, allow := range huangguoHosts {
		if h == allow || strings.HasSuffix(h, "."+allow) {
			return true
		}
	}
	for _, extra := range strings.Split(env("HUANGGUO_EXTRA_HOSTS", ""), ",") {
		extra = strings.ToLower(strings.TrimSpace(extra))
		if extra != "" && (h == extra || strings.HasSuffix(h, "."+extra)) {
			return true
		}
	}
	return false
}

func registerProxyRoutes(r *router) {
	r.GET("/api/huangguo-proxy", handleHuangguoProxy)
	r.POST("/api/huangguo-proxy", handleHuangguoProxy)
	r.GET("/api/sources/:source/cover", handleSourceCover)
	// 媒体（m3u8 + 分片）：不需要 auth，靠令牌本身鉴权（播放器不会带 Bearer）。
	// play.m3u8 是同一处理器的别名：给只会看后缀选解复用器的播放器。
	r.GET("/api/sources/stream", handleSourcesStream)
	r.GET("/api/sources/play.m3u8", handleSourcesStream)
}

func handleHuangguoProxy(c *Ctx) {
	raw := c.query("url")
	if raw == "" {
		jsonErr(c, 400, "缺少 url")
		return
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		jsonErr(c, 400, "非法 url")
		return
	}
	if isPrivateHostname(u.Hostname()) {
		jsonErr(c, 403, "目标地址被拒绝")
		return
	}
	if cfg.ProxyStrict && !huangguoHostAllowed(u.Hostname()) && !mediaPathRE.MatchString(u.Path) {
		jsonErr(c, 403, "域名不在白名单")
		return
	}
	ref := c.query("ref")
	method := "GET"
	if strings.EqualFold(c.query("method"), "POST") {
		method = "POST"
	}
	cacheKey := method + "|" + raw + "|" + ref
	if e := cacheGet(cacheKey); e != nil {
		c.W.Header().Set("Content-Type", e.CType)
		c.W.Header().Set("X-Proxy-Cache", "hit")
		_, _ = c.W.Write(decryptHuangguoCover(e.Body))
		return
	}
	headers := map[string]string{"User-Agent": "Mozilla/5.0 (Linux; Android 16; 25053RT47C) AppleWebKit/537.36"}
	if ref != "" {
		headers["Referer"] = ref
	}
	lowerPath := strings.ToLower(u.Path)
	if method == "GET" && (strings.HasSuffix(lowerPath, ".ts") || strings.HasSuffix(lowerPath, ".mp4") ||
		strings.HasSuffix(lowerPath, ".m4s") || strings.HasSuffix(lowerPath, ".flv")) {
		if err := curlStream(c.W, c.R, raw, fetchOptions{
			Headers: headers, Proxy: settingsStore.get().BackendProxy,
			Timeout: 2 * time.Hour, Redirects: 5, Guard: true,
		}); err != nil {
			jsonErr(c, 502, err.Error())
		}
		return
	}
	var body []byte
	if method == "POST" {
		body = []byte(c.bodyString())
	}
	fr, err := curlFetch(raw, fetchOptions{
		Method: method, Headers: headers, Body: body, Proxy: settingsStore.get().BackendProxy,
		Timeout: 20 * time.Second, MaxBytes: 32 << 20, Redirects: 5, Guard: true,
	})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	var out []byte
	ctype := fr.Headers.Get("Content-Type")
	if mediaPathRE.MatchString(u.Path) && (strings.Contains(ctype, "mpegurl") || strings.Contains(u.Path, ".m3u8")) {
		outText := rewriteM3U8(string(fr.Body), fr.URL, ref, c)
		out = []byte(outText)
		if ctype == "" {
			ctype = "application/vnd.apple.mpegurl"
		}
	} else {
		out = decryptHuangguoCover(fr.Body)
	}
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	c.W.Header().Set("Content-Type", ctype)
	c.W.Header().Set("X-Proxy-Cache", "miss")
	if cacheTTL(cacheKey) > 0 {
		cachePut(cacheKey, &proxyCacheEntry{Body: fr.Body, CType: ctype})
	}
	_, _ = c.W.Write(out)
}

/* ---------------- m3u8 重写（对应 sources/util.js rewritePlaylist） ---------------- */

var playlistURIAttrRE = regexp.MustCompile(`URI="([^"]+)"`)

// rewritePlaylist 把普通 URI 行和 #EXT-X-KEY / #EXT-X-MAP 等的 URI="..."
// 全部换成后端代理地址；wrap 决定代理形式（黄果代理 / 私密源令牌）。
func rewritePlaylist(text, baseURL string, wrap func(absolute string) string) string {
	base, err := url.Parse(baseURL)
	if err != nil {
		return text
	}
	resolve := func(raw string) string {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err != nil {
			return ""
		}
		return base.ResolveReference(u).String()
	}
	text = playlistURIAttrRE.ReplaceAllStringFunc(text, func(match string) string {
		uri := playlistURIAttrRE.FindStringSubmatch(match)[1]
		target := resolve(uri)
		if target == "" {
			return match
		}
		return `URI="` + wrap(target) + `"`
	})
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		uri := strings.TrimSpace(line)
		if uri == "" || strings.HasPrefix(uri, "#") {
			continue
		}
		if target := resolve(uri); target != "" {
			lines[i] = wrap(target)
		}
	}
	return strings.Join(lines, "\n")
}

// 黄果代理的清单重写：分片/密钥回 /api/huangguo-proxy，Referer 原样带上。
func rewriteM3U8(text, baseURL, ref string, c *Ctx) string {
	proxyBase := srcBaseURL(c) + "/api/huangguo-proxy"
	return rewritePlaylist(text, baseURL, func(absolute string) string {
		q := url.Values{}
		q.Set("url", absolute)
		if ref != "" {
			q.Set("ref", ref)
		}
		return proxyBase + "?" + q.Encode()
	})
}

var playlistSuffixRE = regexp.MustCompile(`(?i)\.m3u8?(\?|$)`)

// 私密源清单重写：子清单挂 play.m3u8 后缀（播放器先看后缀选 HLS 解复用器），
// 分片/密钥保持 /stream；令牌原样带上，u 是解析后的绝对地址。
func rewriteSourcePlaylist(text, baseURL, base, token string) string {
	return rewritePlaylist(text, baseURL, func(absolute string) string {
		path := "/api/sources/stream"
		if playlistSuffixRE.MatchString(absolute) {
			path = "/api/sources/play.m3u8"
		}
		return base + path + "?t=" + token + "&u=" + url.QueryEscape(absolute)
	})
}

// 播放列表里所有引用到的地址（普通 URI 行 + URI="..." 属性）
func playlistURIs(text string) []string {
	var out []string
	for _, m := range playlistURIAttrRE.FindAllStringSubmatch(text, -1) {
		out = append(out, m[1])
	}
	for _, line := range strings.Split(text, "\n") {
		uri := strings.TrimSpace(line)
		if uri != "" && !strings.HasPrefix(uri, "#") {
			out = append(out, uri)
		}
	}
	return out
}

/* ---------------- 黄果封面解密 / JPEG 头修复（对应 util.js decryptHuangguoCover） ---------------- */

// 黄果旧版封面头部被换成乱码、DQT 也被卷走时补的标准量化表
var stdDQT = func() []byte {
	luma := []byte{
		16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
		14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
		18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
		49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
	}
	chroma := []byte{
		17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
		24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
		99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
		99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
	}
	out := []byte{0xff, 0xdb, 0x00, 0x43, 0x00}
	out = append(out, luma...)
	out = append(out, 0xff, 0xdb, 0x00, 0x43, 0x01)
	out = append(out, chroma...)
	return out
}()

/*
 * 黄果旧版（cloudfront 那套）的封面：头部一段被换成乱码，后面的 JPEG 码流是明文。
 * 实测前 494 字节不可读，从第一个 DQT（ff db）段开始就是正常数据，补一个 SOI 即可解码。
 * 少数图（渐进式）连 DQT 一起被卷进乱码区，这时按标准量化表补一段再拼。
 */
func repairJpegHead(buf []byte) []byte {
	limit := len(buf) - 4
	if limit > 4096 {
		limit = 4096
	}
	hasSOS := func(from int) bool {
		return bytes.Index(buf[from:], []byte{0xff, 0xda}) > 0
	}
	// 1) 最理想：DQT 还在，直接补 SOI
	for i := 1; i < limit; i++ {
		if buf[i] != 0xff || buf[i+1] != 0xdb {
			continue
		}
		segLen := int(binary.BigEndian.Uint16(buf[i+2:]))
		if segLen < 60 || segLen > 300 || !hasSOS(i) {
			continue
		}
		return append([]byte{0xff, 0xd8}, buf[i:]...)
	}
	// 2) DQT 也没了：找 SOF（SOF2 是渐进式，同样适用），前面补标准量化表
	for i := 1; i < limit; i++ {
		if buf[i] != 0xff || (buf[i+1] != 0xc0 && buf[i+1] != 0xc2) {
			continue
		}
		segLen := int(binary.BigEndian.Uint16(buf[i+2:]))
		if segLen < 8 || segLen > 300 || !hasSOS(i) {
			continue
		}
		out := []byte{0xff, 0xd8}
		out = append(out, stdDQT...)
		return append(out, buf[i:]...)
	}
	return nil
}

// decryptHuangguoCover 解开黄果 AES-128-CBC 加密封面（key/iv 是 ASCII 16 字节），
// 并修图片头；AES 不成立时按「头部被换成乱码」修 JPEG 头。已是正常图片时幂等。
func decryptHuangguoCover(buf []byte) []byte {
	if len(buf) < 32 || isImageBytes(buf) {
		return buf
	}
	var out []byte
	if len(buf)%aes.BlockSize == 0 {
		if block, err := aes.NewCipher([]byte("f5d965df75336270")); err == nil {
			plain := make([]byte, len(buf))
			cipher.NewCBCDecrypter(block, []byte("97b60374abc2fbe1")).CryptBlocks(plain, buf)
			// Node createDecipheriv 默认 PKCS7 去填充，填充不对整段作废
			if pad := int(plain[len(plain)-1]); pad >= 1 && pad <= aes.BlockSize && pad <= len(plain) {
				ok := true
				for _, b := range plain[len(plain)-pad:] {
					if int(b) != pad {
						ok = false
						break
					}
				}
				if ok {
					out = plain[:len(plain)-pad]
				}
			}
		}
	}
	// 头修复：签名校验后 offset 6 XOR 0x0E（APK repairCoverHeader 同款）
	if len(out) >= 12 {
		png := out[0] == 0x89 && out[1] == 0x50 && out[2] == 0x4e && out[3] == 0x47 &&
			out[4] == 0x0d && out[5] == 0x0a && out[6] == 0x14 && out[7] == 0x0a
		jpeg := out[0] == 0xff && out[1] == 0xd8 && out[2] == 0xff
		ok := png
		if jpeg {
			switch out[3] {
			case 0xe0: // JFIF
				ok = out[6] == 0x44 && out[7] == 0x46 && out[8] == 0x49 && out[9] == 0x46 && out[10] == 0
			case 0xdb: // DQT
				ok = out[6]&0xfc == 0x0c
			case 0xe1: // Exif
				ok = out[6] == 0x4b && out[7] == 0x78 && out[8] == 0x69 && out[9] == 0x66
			case 0xe2: // GCC_
				ok = out[6] == 0x47 && out[7] == 0x43 && out[8] == 0x43 && out[9] == 0x5f
			}
		}
		if ok {
			out[6] ^= 0x0e
		}
	}
	if len(out) > 0 && isImageBytes(out) {
		return out
	}
	// AES 不成立时再按「头部被换成乱码」处理一次（黄果旧版图床就是这种）
	if patched := repairJpegHead(buf); patched != nil && isImageBytes(patched) {
		return patched
	}
	return buf
}

func isImageBytes(b []byte) bool {
	if len(b) < 12 {
		return false
	}
	if b[0] == 0xff && b[1] == 0xd8 {
		return true
	}
	if b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47 &&
		b[4] == 0x0d && b[5] == 0x0a && b[6] == 0x1a && b[7] == 0x0a {
		return true
	}
	if b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 &&
		b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50 {
		return true
	}
	if b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x38 {
		return true
	}
	return false
}

// 按魔数判断图片类型（含 WebP，黄果旧版有一批封面就是 WebP）
func imageTypeOf(b []byte) string {
	if len(b) < 12 {
		return ""
	}
	switch {
	case b[0] == 0xff && b[1] == 0xd8:
		return "image/jpeg"
	case b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47:
		return "image/png"
	case b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46:
		return "image/gif"
	case b[0] == 0x52 && b[1] == 0x49 && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50:
		return "image/webp"
	}
	return ""
}

func mimeOf(b []byte) string {
	if t := imageTypeOf(b); t != "" {
		return t
	}
	return "application/octet-stream"
}

/* ---------------- 私密源封面代理（对应 sources/index.js loadCover） ----------------
 * 缓存 10 分钟 / 240 张、单张总预算 8 秒、图床连续连接失败 2 次熔断 45 秒、
 * 黄果旧版图床镜像域名重试、401/403 先补 Referer 再走管理台代理。
 */

const (
	coverTTLms     = 10 * 60 * 1000
	coverMax       = 240
	coverBudgetMs  = 8000
	breakerAfter   = 2
	breakerMs      = 45 * 1000
	mediaMaxBytes  = 64 << 20
	sourceTokenTTL = 10 * 60 * 1000
)

type coverEntry struct {
	Body    []byte
	Type    string
	Expires int64
}

type coverBreaker struct {
	fails int
	until int64
}

var (
	coverMu       sync.Mutex
	coverCache    = map[string]*coverEntry{}
	coverOrder    []string
	coverBreakers = map[string]*coverBreaker{}
)

// 取图/取流的抓取入口，留变量方便测试替身
var (
	sourceCoverFetch = curlFetch
	sourceMediaFetch = curlFetch
)

/*
黄果旧版的图床换过域名：upload 那批写死在 pic.zdmhyg.cn 上，这个域名现在已经解析不出来。

	同一批对象在 lkkwip 那个域名上还在，取不到就换域名再取一次（路径不变）。
*/
var coverMirrors = map[string][]string{
	"pic.zdmhyg.cn":     {"zzzznnn.lkkwip.cn"},
	"zzzznnn.lkkwip.cn": {"pic.zdmhyg.cn"},
}

func coverVariants(target *url.URL) []*url.URL {
	out := []*url.URL{target}
	for _, host := range coverMirrors[target.Host] {
		alt := *target
		alt.Host = host
		out = append(out, &alt)
	}
	return out
}

// 这个图床是不是正处在熔断期（有镜像时全部变体都熔断才算整站不通）
func isCoverHostBroken(rawURL string) bool {
	target, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	now := nowMs()
	coverMu.Lock()
	defer coverMu.Unlock()
	for _, candidate := range coverVariants(target) {
		hit := coverBreakers[candidate.Host]
		if hit == nil || hit.until <= now {
			return false
		}
	}
	return true
}

// 取一张封面，解成能直接渲染的图片字节；路由和首屏预热共用，拿不到返回 nil。
func loadSourceCover(sourceID, targetURL string) *coverEntry {
	cacheKey := sourceID + "|" + targetURL
	coverMu.Lock()
	if hit := coverCache[cacheKey]; hit != nil && hit.Expires > nowMs() {
		coverMu.Unlock()
		return hit
	}
	coverMu.Unlock()

	target, err := url.Parse(targetURL)
	if err != nil || (target.Scheme != "http" && target.Scheme != "https") {
		return nil
	}
	deadline := nowMs() + coverBudgetMs
	left := func() time.Duration {
		ms := deadline - nowMs()
		if ms < 1200 {
			ms = 1200
		}
		return time.Duration(ms) * time.Millisecond
	}

	// 封面 CDN 的防盗链规则两派都有：有的认 Referer，有的只要带 Referer 就 403。
	// 先裸取，被拒了再补源站 Referer 重试，真被出口 IP 拦（401/403）才走后端代理。
	fetchCover := func(candidate *url.URL, referer, viaBackendProxy bool) *fetchResult {
		headers := map[string]string{"Accept": "image/*,*/*", "User-Agent": srcUA}
		if referer {
			headers["Referer"] = candidate.Scheme + "://" + candidate.Host + "/"
		}
		proxy := ""
		timeoutCap := 15 * time.Second
		if viaBackendProxy {
			proxy = srcBackendProxy()
			timeoutCap = 12 * time.Second
		}
		timeout := left()
		if timeout > timeoutCap {
			timeout = timeoutCap
		}
		fr, err := sourceCoverFetch(candidate.String(), fetchOptions{
			Headers: headers, Proxy: proxy, Timeout: timeout,
			MaxBytes: 8 << 20, Redirects: 5, Guard: true,
		})
		if err != nil {
			return nil
		}
		return fr
	}

	for _, candidate := range coverVariants(target) {
		if nowMs() >= deadline {
			break
		}
		// 整个图床不通时，一屏 24 张图不该各跑一遍超时：连着两次彻底失败先熔断 45 秒
		coverHost := candidate.Host
		coverMu.Lock()
		breaker := coverBreakers[coverHost]
		broken := breaker != nil && breaker.until > nowMs()
		coverMu.Unlock()
		if broken {
			continue
		}

		upstream := fetchCover(candidate, false, false)
		if upstream != nil && (upstream.Status == 401 || upstream.Status == 403) {
			upstream = fetchCover(candidate, true, false)
		}
		// 只有 401/403 才值得动用代理（出口 IP 被拦，换个出口能治）；超时/DNS 不通走代理只是再等一次
		if upstream != nil && (upstream.Status == 401 || upstream.Status == 403) && nowMs() < deadline {
			upstream = fetchCover(candidate, true, true)
		}
		if upstream == nil || upstream.Status < 200 || upstream.Status >= 300 {
			// 只有「连响应都没拿到」才算整个图床不通；404/403 是图没了/防盗链，host 本身是通的
			if upstream == nil {
				coverMu.Lock()
				fails := 1
				if b := coverBreakers[coverHost]; b != nil {
					fails = b.fails + 1
				}
				if fails >= breakerAfter {
					coverBreakers[coverHost] = &coverBreaker{fails: 0, until: nowMs() + breakerMs}
				} else {
					coverBreakers[coverHost] = &coverBreaker{fails: fails}
				}
				coverMu.Unlock()
			}
			continue
		}
		coverMu.Lock()
		delete(coverBreakers, coverHost)
		coverMu.Unlock()
		// 黄果旧版封面是 AES 密文（响应头还给成 binary/octet-stream），解一次再按魔数纠正类型
		body := decryptHuangguoCover(upstream.Body)
		declared := upstream.Headers.Get("Content-Type")
		typ := imageTypeOf(body)
		if typ == "" && strings.HasPrefix(declared, "image/") {
			typ = declared
		}
		if typ == "" {
			continue
		}
		entry := &coverEntry{Body: body, Type: typ, Expires: nowMs() + coverTTLms}
		coverMu.Lock()
		if _, exists := coverCache[cacheKey]; !exists {
			for len(coverCache) >= coverMax && len(coverOrder) > 0 {
				oldest := coverOrder[0]
				coverOrder = coverOrder[1:]
				delete(coverCache, oldest)
			}
			coverOrder = append(coverOrder, cacheKey)
		}
		coverCache[cacheKey] = entry
		coverMu.Unlock()
		return entry
	}
	return nil
}

/*
 * 封面不走 Bearer：<img src> 带不上 Authorization 头，加了鉴权就等于所有私密封面
 * 全是 401 破图。匿名可取，但只放行公网 http(s)、有大小上限、且必须是图片
 * （解不出来就 404/302，让前端走占位图或自己直连）。
 */
func handleSourceCover(c *Ctx) {
	target, err := url.Parse(c.query("url"))
	if err != nil || target.Host == "" {
		jsonErr(c, 400, "无效封面地址")
		return
	}
	if target.Scheme != "http" && target.Scheme != "https" {
		jsonErr(c, 400, "仅支持 http/https")
		return
	}
	if _, err := assertPublicURL(target.String()); err != nil {
		jsonErr(c, 403, err.Error())
		return
	}
	// 有些封面 CDN 只认住宅/手机出口，客户端带 redirect=1 时由它自己去取
	if c.query("redirect") == "1" {
		c.W.Header().Set("Location", target.String())
		c.W.WriteHeader(http.StatusFound)
		return
	}
	provider := srcByID(c.param("source"))
	// 取不到图时的退路：帝果这类 coverDirect 源把原始地址还给客户端，
	// 让图从用户自己的网络出去；其余源 404 走占位图。
	handOverToClient := func() {
		if provider != nil && provider.coverDirect {
			c.W.Header().Set("Cache-Control", "no-store")
			c.W.Header().Set("Location", target.String())
			c.W.WriteHeader(http.StatusFound)
			return
		}
		c.W.WriteHeader(http.StatusNotFound)
	}
	/*
	 * 图床已经判定不通时给 503 而不是 404：手机端收到 404 会以为「后端没这张图」，
	 * 再自己直连试 8 秒 —— 同一张挂住的图纯属白等。503 让它立刻放弃画占位色块。
	 * 帝果例外（302 让手机自己取，它认手机出口）。
	 */
	if !(provider != nil && provider.coverDirect) && isCoverHostBroken(target.String()) {
		c.W.Header().Set("Cache-Control", "no-store")
		jsonErr(c, 503, "封面图床暂时不可达，稍后自动恢复")
		return
	}
	entry := loadSourceCover(c.param("source"), target.String())
	if entry == nil {
		handOverToClient()
		return
	}
	c.W.Header().Set("Content-Type", entry.Type)
	c.W.Header().Set("Cache-Control", "private, max-age=600")
	_, _ = c.W.Write(entry.Body)
}

/* ---------------- 媒体令牌 ----------------
 * 播放地址不能直接给客户端：剧果这类源的分片要靠 Set-Cookie 的 CloudFront 签名，
 * 手机/电视的播放器带不上，只能由后端持有。
 * 令牌 = AES-256-GCM 密封的载荷（认证加密即签名，篡改必验不过；Cookie/Referer
 * 不明文暴露），绑账号、10 分钟过期，避免把后端变成开放代理。
 * 密钥进程内随机生成，重启后旧令牌失效（与 Node 版内存令牌表一致）。
 */

type sourceMediaToken struct {
	UserID    string   `json:"uid"`
	URL       string   `json:"url"`
	Referer   string   `json:"referer,omitempty"`
	Cookie    string   `json:"cookie,omitempty"`
	UserAgent string   `json:"ua,omitempty"`
	Source    string   `json:"source,omitempty"`
	ID        string   `json:"id,omitempty"`
	Episode   int      `json:"episode,omitempty"`
	Hosts     []string `json:"hosts,omitempty"` // 允许的 origin 集合，清单重写时逐层并入
	Proxy     string   `json:"proxy,omitempty"` // 「仅代理」/mediaProxy 的取流代理，逐层继承
	Expires   int64    `json:"exp"`
}

var (
	sourceTokenKeyOnce sync.Once
	sourceTokenKey     []byte
)

func sourceTokenCipher() cipher.AEAD {
	sourceTokenKeyOnce.Do(func() {
		sourceTokenKey = make([]byte, 32)
		if _, err := rand.Read(sourceTokenKey); err != nil {
			sourceTokenKey = nil
		}
	})
	if sourceTokenKey == nil {
		return nil
	}
	block, err := aes.NewCipher(sourceTokenKey)
	if err != nil {
		return nil
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil
	}
	return gcm
}

func issueSourceToken(tok sourceMediaToken) string {
	gcm := sourceTokenCipher()
	if gcm == nil {
		return ""
	}
	if tok.Expires == 0 {
		tok.Expires = nowMs() + sourceTokenTTL
	}
	plain, err := json.Marshal(tok)
	if err != nil {
		return ""
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return ""
	}
	sealed := gcm.Seal(nonce, nonce, plain, nil)
	return base64.RawURLEncoding.EncodeToString(sealed)
}

func parseSourceToken(t string) (*sourceMediaToken, bool) {
	gcm := sourceTokenCipher()
	if gcm == nil || t == "" {
		return nil, false
	}
	sealed, err := base64.RawURLEncoding.DecodeString(t)
	if err != nil || len(sealed) <= gcm.NonceSize() {
		return nil, false
	}
	plain, err := gcm.Open(nil, sealed[:gcm.NonceSize()], sealed[gcm.NonceSize():], nil)
	if err != nil {
		return nil, false
	}
	var tok sourceMediaToken
	if json.Unmarshal(plain, &tok) != nil {
		return nil, false
	}
	if tok.URL == "" || tok.UserID == "" || tok.Expires < nowMs() {
		return nil, false
	}
	return &tok, true
}

/* ---------------- 私密源媒体代理（对应 sources/index.js stream） ---------------- */

// 分片的 Content-Type 不可信（CDN 随手回 text/vnd.trolltech.linguist 之类），按扩展名兜底
var mediaTypes = map[string]string{
	"ts": "video/mp2t", "m4s": "video/iso.segment", "mp4": "video/mp4",
	"m4a": "audio/mp4", "aac": "audio/aac", "mp3": "audio/mpeg",
	"vtt": "text/vtt", "key": "application/octet-stream",
	"jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "webp": "image/webp",
}

func mediaTypeOf(pathname, upstreamType string) string {
	if i := strings.LastIndex(pathname, "."); i >= 0 {
		if known := mediaTypes[strings.ToLower(pathname[i+1:])]; known != "" {
			return known
		}
	}
	lower := strings.ToLower(upstreamType)
	if strings.HasPrefix(lower, "video/") || strings.HasPrefix(lower, "audio/") || strings.HasPrefix(lower, "image/") {
		return upstreamType
	}
	return "application/octet-stream"
}

func originOf(u *url.URL) string {
	return u.Scheme + "://" + u.Host
}

func mediaErrorHeader(c *Ctx, reason string) {
	// encodeURIComponent 同款：空格 %20 而不是 +
	c.W.Header().Set("X-Veyra-Error", strings.ReplaceAll(url.QueryEscape(reason), "+", "%20"))
}

func writeMediaConnError(c *Ctx, err error) {
	reason := "上游连接失败：" + err.Error()
	mediaErrorHeader(c, reason)
	jsonErr(c, 502, reason)
}

func writeMediaUpstreamError(c *Ctx, status int, tried string, hasProxy bool) {
	reason := "上游返回 " + strconv.Itoa(status) + "（" + tried + "）"
	/*
	 * 403 且一条代理都没有时，问题不在播放器也不在解析：源站按出口 IP 拦了这台机器。
	 * 不说清楚的话，用户只会反复点播放，然后觉得「这功能是坏的」。
	 */
	if (status == 401 || status == 403) && !hasProxy {
		reason += "：源站按出口 IP 拦截，这台服务器的网络取不到流。到「设置 → 网络」配一个后端代理（用手机或住宅出口）再试"
	}
	mediaErrorHeader(c, reason)
	writeJSON(c.W, 502, map[string]any{"error": reason, "upstream": status})
}

var streamMediaExtRE = regexp.MustCompile(`(?i)\.(ts|m4s|mp4|m4a|aac|mp3|flv|key|jpg|jpeg|png|webp|gif|avif|vtt)$`)

/*
 * 媒体代理：令牌里带着源地址、Referer、Cookie、UA，客户端只认令牌。
 * 分片地址同样走这里，所以 m3u8 重写时把令牌原样带上。
 * stream 与 play.m3u8 同一个处理器（后缀只影响播放器选解复用器）。
 */
func handleSourcesStream(c *Ctx) {
	token, ok := parseSourceToken(c.query("t"))
	if !ok {
		jsonErr(c, 404, "播放地址已过期，请重新点开这一集")
		return
	}
	rootURL, err := url.Parse(token.URL)
	if err != nil {
		jsonErr(c, 400, "无效地址")
		return
	}
	origin := originOf(rootURL)
	target := rootURL
	if raw := c.query("u"); raw != "" {
		parsed, err := url.Parse(raw)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			jsonErr(c, 400, "无效地址")
			return
		}
		target = parsed
	}
	/*
	 * 只允许令牌自带的主机集合，防止拿令牌当跳板。
	 * 有些源的播放列表和分片分属不同 CDN，所以重写播放列表时会把新出现的主机
	 * 并入令牌，逐层继承。字面内网地址一律拒（清单里塞进来的也不行）。
	 */
	allowed := token.Hosts
	if len(allowed) == 0 {
		allowed = []string{origin}
	}
	targetOrigin := originOf(target)
	allowedHit := false
	for _, host := range allowed {
		if host == targetOrigin {
			allowedHit = true
			break
		}
	}
	if !allowedHit {
		jsonErr(c, 403, "地址不在允许范围内")
		return
	}
	if isLiteralPrivateHost(target.Hostname()) {
		jsonErr(c, 403, "地址不在允许范围内")
		return
	}

	headers := map[string]string{
		"Referer": token.Referer,
		"Accept":  "*/*",
	}
	if headers["Referer"] == "" {
		headers["Referer"] = origin + "/"
	}
	if token.Cookie != "" {
		headers["Cookie"] = token.Cookie
	}
	if token.UserAgent != "" {
		headers["User-Agent"] = token.UserAgent
	}
	/*
	 * Range 必须一路透到源站。播放器取分片、seek、以及 iOS 原生 HLS 都会先发
	 * Range: bytes=0-1 探能力；后端若吞掉它回 200 全量，播放器会判定「服务端不支持
	 * 断点」，seek 失效、大分片整段重下，弱网下直接卡死。
	 */
	rangeHeader := strings.TrimSpace(c.R.Header.Get("Range"))
	if rangeHeader != "" {
		headers["Range"] = rangeHeader
		headers["Accept-Encoding"] = "identity" // 压缩字节与 Range 互斥
	}

	// 「仅代理」的令牌带着代理地址，播放列表 / 密钥 / 分片全部经它出去；
	// 没带时管理台后端代理是备选（帝果这类源直连被出口 IP 拦）。
	proxy := token.Proxy
	spare := ""
	if proxy == "" {
		spare = srcBackendProxy()
	}
	tried := "直连"
	if proxy != "" {
		tried = "代理"
	}

	/*
	 * 已知是媒体分片/文件（扩展名明确）就流式转发，大文件不进内存；
	 * 清单和未知类型走缓冲取流（要判 #EXTM3U、重写 URI、并入新主机、根地址重签）。
	 */
	if streamMediaExtRE.MatchString(target.Path) {
		streamSourceMedia(c, token, target, headers, rangeHeader, proxy, spare, tried)
		return
	}
	bufferedSourceMedia(c, token, target, allowed, headers, rangeHeader, proxy, spare, tried)
}

// 流式分片：响应头先审后放行，401/403/5xx/连接错误在写出任何字节前换路重试。
func streamSourceMedia(c *Ctx, token *sourceMediaToken, target *url.URL, headers map[string]string, rangeHeader, proxy, spare, tried string) {
	attempt := func(via string, headTimeout time.Duration) (*streamResult, error) {
		return curlStreamChecked(c.W, c.R, target.String(), fetchOptions{
			Headers: headers, Proxy: via, Timeout: 2 * time.Hour, HeadTimeout: headTimeout,
			Redirects: 5, Guard: false,
		}, func(status int, hdrs http.Header) bool {
			if status != 200 && status != 206 {
				return false
			}
			c.W.Header().Set("Content-Type", mediaTypeOf(target.Path, hdrs.Get("Content-Type")))
			c.W.Header().Set("Cache-Control", "no-store")
			c.W.Header().Set("Accept-Ranges", "bytes")
			return true
		})
	}
	blocked := func(status int) bool {
		return status >= 500 || status == 401 || status == 403
	}

	// 有代理备选时直连只给一轮短等：帝果直连是「挂到超时」，等满播放器早就不等了
	rounds := 6 // CloudFront 出口随机重置（单次约 3/10 通），3 轮不够
	headTimeout := 25 * time.Second
	if spare != "" {
		rounds = 1
		headTimeout = 12 * time.Second
	}
	var result *streamResult
	var err error
	for i := 0; i < rounds; i++ {
		if i > 0 {
			time.Sleep(400 * time.Millisecond)
		}
		result, err = attempt(proxy, headTimeout)
		if err == nil && result.Committed {
			return
		}
		if err == nil && result.Status < 500 {
			break // 4xx 重试多少次都一样
		}
	}
	// 403/401 和 5xx/连接错误一样要换通道再试（媒体服务器对机房出口回 403）
	if spare != "" && (err != nil || blocked(result.Status)) {
		tried += "失败，改走代理"
		result, err = attempt(spare, 25*time.Second)
		if err == nil && result.Committed {
			return
		}
	}
	if err != nil {
		writeMediaConnError(c, err)
		return
	}
	if result.Status == 416 && rangeHeader != "" {
		if cr := result.Headers.Get("Content-Range"); cr != "" {
			c.W.Header().Set("Content-Range", cr)
		}
		c.W.WriteHeader(416)
		return
	}
	writeMediaUpstreamError(c, result.Status, tried, proxy != "" || spare != "")
}

// 缓冲取流：清单判定/重写、根地址重签、5xx 与连接错误重试、被拦换代理。
func bufferedSourceMedia(c *Ctx, token *sourceMediaToken, target *url.URL, allowed []string, headers map[string]string, rangeHeader, proxy, spare, tried string) {
	/*
	 * 清单/分片取一次就 502 太脆：源站前面挂着好几层 CDN，偶发 5xx 和连接重置
	 * 都出现过。这里对 5xx 与连接错误重试两轮，4xx 不重试。
	 * 但有代理可换时第一轮失败就直接换路：直连对帝果这类源是「挂到超时」，
	 * 三轮等满播放器早就不等了，代理再通也没人看到。
	 */
	fetchMedia := func(via string, rounds int, timeout time.Duration) (*fetchResult, error) {
		var last *fetchResult
		var lastErr error
		for i := 0; i < rounds; i++ {
			if i > 0 {
				time.Sleep(400 * time.Millisecond)
			}
			fr, err := sourceMediaFetch(target.String(), fetchOptions{
				Headers: headers, Proxy: via, Timeout: timeout,
				MaxBytes: mediaMaxBytes, Redirects: 5, Guard: false,
			})
			if err != nil {
				last, lastErr = nil, err
				continue
			}
			if fr.Status < 500 {
				return fr, nil
			}
			last, lastErr = fr, nil
		}
		return last, lastErr
	}

	var upstream *fetchResult
	var err error
	if spare != "" {
		upstream, err = fetchMedia(proxy, 1, 12*time.Second)
		if err != nil {
			tried += "失败，改走代理"
			upstream, err = fetchMedia(spare, 6, 25*time.Second)
		}
	} else {
		upstream, err = fetchMedia(proxy, 6, 25*time.Second)
	}
	// 403/401 和 5xx 一样要换通道再试：帝果媒体服务器对机房出口回的是 403
	if err == nil && spare != "" && proxy == "" &&
		(upstream.Status >= 500 || upstream.Status == 401 || upstream.Status == 403) {
		upstream, err = fetchMedia(spare, 6, 25*time.Second)
	}
	if err != nil {
		writeMediaConnError(c, err)
		return
	}

	/*
	 * 有些源的播放地址带十几秒有效的签名，用户点开暂停一会儿再播就会 403。
	 * 根地址失效时让 provider 重新要一次，分片/子列表不重签（它们由播放列表实时下发）。
	 */
	if upstream.Status >= 400 && target.String() == token.URL && token.ID != "" {
		if provider := srcByID(token.Source); provider != nil && provider.refresh != nil {
			episode := token.Episode
			if episode < 1 {
				episode = 1
			}
			if fresh, ferr := provider.refresh(token.ID, episode); ferr == nil &&
				fresh != nil && fresh.URL != "" && fresh.URL != token.URL {
				if freshTarget, perr := url.Parse(fresh.URL); perr == nil {
					token.URL = fresh.URL
					if fresh.Referer != "" {
						headers["Referer"] = fresh.Referer
						token.Referer = fresh.Referer
					}
					if fresh.Cookie != "" {
						headers["Cookie"] = fresh.Cookie
						token.Cookie = fresh.Cookie
					}
					if fresh.UserAgent != "" {
						headers["User-Agent"] = fresh.UserAgent
						token.UserAgent = fresh.UserAgent
					}
					target = freshTarget
					if !containsString(allowed, originOf(target)) {
						allowed = append(allowed, originOf(target))
					}
					fr, ferr := sourceMediaFetch(target.String(), fetchOptions{
						Headers: headers, Proxy: proxy, Timeout: 25 * time.Second,
						MaxBytes: mediaMaxBytes, Redirects: 5, Guard: false,
					})
					if ferr != nil {
						writeMediaConnError(c, ferr)
						return
					}
					upstream = fr
				}
			}
		}
	}

	if upstream.Status == 416 && rangeHeader != "" {
		if cr := upstream.Headers.Get("Content-Range"); cr != "" {
			c.W.Header().Set("Content-Range", cr)
		}
		c.W.WriteHeader(416)
		return
	}
	if upstream.Status < 200 || upstream.Status >= 300 {
		writeMediaUpstreamError(c, upstream.Status, tried, proxy != "" || spare != "")
		return
	}

	/*
	 * 判定和重写都要用「最后一跳」的地址。帝果这类源给的是跳转地址：
	 * /addons/vplayer/?… 302 到真正的 HLS 目录，分片在清单里是相对路径。
	 * 拿第一跳的 URL 当 base，相对路径就会解析到 /addons/ 下面，整集分片全 404。
	 */
	mediaURL := target
	if upstream.URL != "" {
		if parsed, perr := url.Parse(upstream.URL); perr == nil {
			mediaURL = parsed
		}
	}
	ctype := upstream.Headers.Get("Content-Type")
	bodyText := string(upstream.Body)
	isPlaylist := strings.Contains(strings.ToLower(ctype), "mpegurl") ||
		playlistSuffixRE.MatchString(mediaURL.Path) ||
		strings.Contains(bodyText[:min(16, len(bodyText))], "#EXTM3U")

	if isPlaylist {
		/*
		 * 播放列表里出现的新主机（分片 CDN、密钥服务器）并入令牌，下一层就放行；
		 * 没有新主机时沿用原令牌，避免每个请求都签一次。
		 * 字面内网主机不并入（清单被塞内网地址也不能当跳板）。
		 */
		hosts := append([]string{}, allowed...)
		for _, uri := range playlistURIs(bodyText) {
			ref, perr := url.Parse(strings.TrimSpace(uri))
			if perr != nil {
				continue
			}
			abs := mediaURL.ResolveReference(ref)
			if (abs.Scheme == "http" || abs.Scheme == "https") && !isLiteralPrivateHost(abs.Hostname()) &&
				!containsString(hosts, originOf(abs)) {
				hosts = append(hosts, originOf(abs))
			}
		}
		key := c.query("t")
		if len(hosts) > len(allowed) {
			next := *token
			next.URL = target.String()
			next.Hosts = hosts
			next.Expires = 0 // 重新签发，10 分钟重新起算（与 Node 版 issueToken 一致）
			if issued := issueSourceToken(next); issued != "" {
				key = issued
			}
		}
		body := rewriteSourcePlaylist(bodyText, mediaURL.String(), srcBaseURL(c), key)
		c.W.Header().Set("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8")
		c.W.Header().Set("Cache-Control", "no-store")
		_, _ = c.W.Write([]byte(body))
		return
	}

	status := 200
	if upstream.Status == 206 {
		status = 206
	}
	if cr := upstream.Headers.Get("Content-Range"); cr != "" {
		c.W.Header().Set("Content-Range", cr)
	}
	c.W.Header().Set("Accept-Ranges", "bytes")
	c.W.Header().Set("Content-Type", mediaTypeOf(mediaURL.Path, ctype))
	c.W.Header().Set("Content-Length", strconv.Itoa(len(upstream.Body)))
	c.W.Header().Set("Cache-Control", "no-store")
	c.W.WriteHeader(status)
	_, _ = c.W.Write(upstream.Body)
}

func containsString(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
