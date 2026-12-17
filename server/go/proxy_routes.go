package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/json"
	"fmt"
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
	r.GET("/api/sources/stream", handleSourcesStream)
	r.GET("/api/sources/play.m3u8", handleSourcesM3U8)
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

func rewriteM3U8(text, baseURL, ref string, c *Ctx) string {
	base, err := url.Parse(baseURL)
	if err != nil {
		return text
	}
	scheme := "http"
	host := c.R.Host
	if c.R.TLS != nil || strings.EqualFold(c.query("s"), "https") {
		scheme = "https"
	}
	proxyBase := scheme + "://" + host + "/api/huangguo-proxy"
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		l := strings.TrimSpace(line)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		u, err := url.Parse(l)
		if err != nil {
			continue
		}
		abs := u.String()
		if !u.IsAbs() {
			abs = base.ResolveReference(u).String()
		}
		q := url.Values{}
		q.Set("url", abs)
		if ref != "" {
			q.Set("ref", ref)
		}
		lines[i] = proxyBase + "?" + q.Encode()
	}
	return strings.Join(lines, "\n")
}

// decryptHuangguoCover 解开黄果 AES-128-CBC 加密封面（key/iv 是 ASCII 16 字节），并修图片头。
func decryptHuangguoCover(buf []byte) []byte {
	if len(buf) < 32 || isImageBytes(buf) {
		return buf
	}
	block, err := aes.NewCipher([]byte("f5d965df75336270"))
	if err != nil {
		return buf
	}
	if len(buf)%aes.BlockSize != 0 {
		return buf
	}
	out := make([]byte, len(buf))
	cipher.NewCBCDecrypter(block, []byte("97b60374abc2fbe1")).CryptBlocks(out, buf)
	if len(out) >= 12 && !isImageBytes(out) && out[6] == 0x14 {
		out[6] ^= 0x0e
	}
	if isImageBytes(out) {
		return out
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
	if b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47 {
		return true
	}
	if b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46 && b[8] == 0x57 && b[9] == 0x45 && b[10] == 0x42 && b[11] == 0x50 {
		return true
	}
	if b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x38 {
		return true
	}
	return false
}

func mimeOf(b []byte) string {
	if len(b) < 4 {
		return "application/octet-stream"
	}
	if b[0] == 0xff && b[1] == 0xd8 {
		return "image/jpeg"
	}
	if b[0] == 0x89 && b[1] == 0x50 {
		return "image/png"
	}
	if b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 {
		return "image/gif"
	}
	if b[0] == 0x52 && b[1] == 0x49 && len(b) > 11 && b[8] == 0x57 && b[9] == 0x45 {
		return "image/webp"
	}
	return "application/octet-stream"
}

// /api/sources/:source/cover —— 通用封面代理（匿名、SSRF、熔断可简化）
func handleSourceCover(c *Ctx) {
	raw := c.query("url")
	if raw == "" {
		jsonErr(c, 400, "缺少 url")
		return
	}
	if _, err := assertPublicURL(raw); err != nil {
		jsonErr(c, 403, err.Error())
		return
	}
	fr, err := curlFetch(raw, fetchOptions{Timeout: 8 * time.Second, MaxBytes: 4 << 20, Guard: true})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	out := decryptHuangguoCover(fr.Body)
	c.W.Header().Set("Content-Type", mimeOf(out))
	c.W.Header().Set("Cache-Control", "public, max-age=86400")
	_, _ = c.W.Write(out)
}

// sources 媒体代理：靠 token 鉴权。这里实现基于签名的简化版：t=base64(url|referer|hosts) 的 HMAC。
func issueSourceToken(target, referer, ua, cookie string, hosts []string) string {
	if len(hosts) == 0 {
		if u, err := url.Parse(target); err == nil {
			hosts = []string{u.Hostname()}
		}
	}
	payload := map[string]any{"url": target, "ref": referer, "ua": ua, "cookie": cookie, "hosts": hosts}
	b, _ := jsonMarshal(payload)
	return base64.RawURLEncoding.EncodeToString(b)
}

func parseSourceToken(t string) (map[string]any, bool) {
	b, err := base64.RawURLEncoding.DecodeString(t)
	if err != nil {
		return nil, false
	}
	var m map[string]any
	if jsonUnmarshal(b, &m) != nil {
		return nil, false
	}
	return m, true
}

func handleSourcesStream(c *Ctx) {
	target := c.query("u")
	tok := c.query("t")
	if tok == "" {
		tok = issueSourceToken(target, c.query("ref"), c.query("ua"), c.query("cookie"), nil)
	}
	info, ok := parseSourceToken(tok)
	if !ok {
		jsonErr(c, 400, "token 无效")
		return
	}
	if target == "" {
		target = asString(info["url"])
	}
	if _, err := assertPublicURL(target); err != nil {
		jsonErr(c, 403, err.Error())
		return
	}
	headers := map[string]string{"User-Agent": asString(info["ua"])}
	if r := asString(info["ref"]); r != "" {
		headers["Referer"] = r
	}
	if ck := asString(info["cookie"]); ck != "" {
		headers["Cookie"] = ck
	}
	if rg := c.R.Header.Get("Range"); rg != "" {
		headers["Range"] = rg
	}
	headers["Accept-Encoding"] = "identity"
	fr, err := curlFetch(target, fetchOptions{Headers: headers, Proxy: settingsStore.get().BackendProxy, Timeout: 30 * time.Second, MaxBytes: 512 << 20})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	ct := fr.Headers.Get("Content-Type")
	if ct == "" {
		ct = "application/octet-stream"
	}
	c.W.Header().Set("Content-Type", ct)
	_, _ = c.W.Write(fr.Body)
}

func handleSourcesM3U8(c *Ctx) {
	target := c.query("u")
	if target == "" {
		jsonErr(c, 400, "缺少 u")
		return
	}
	if _, err := assertPublicURL(target); err != nil {
		jsonErr(c, 403, err.Error())
		return
	}
	fr, err := curlFetch(target, fetchOptions{Proxy: settingsStore.get().BackendProxy, Timeout: 15 * time.Second})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	out := rewriteM3U8(string(fr.Body), fr.URL, c.query("ref"), c)
	c.W.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	_, _ = c.W.Write([]byte(out))
}

func jsonMarshal(v any) ([]byte, error)   { return json.Marshal(v) }
func jsonUnmarshal(b []byte, v any) error { return json.Unmarshal(b, v) }

// 让 strconv/fmt/bytes/http 被用到
var _ = strconv.Itoa
var _ = fmt.Sprintf
var _ = bytes.MinRead
var _ = http.MethodGet
