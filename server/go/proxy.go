package main

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

func osRemove(p string) error { return os.Remove(p) }

// ---------- SSRF 防护 ----------
var privateV4 = []struct{ base, bits uint32 }{
	{0x00000000, 8},  // 0/8
	{0x0a000000, 8},  // 10/8
	{0x7f000000, 8},  // 127/8
	{0x64400000, 10}, // 100.64/10 CGNAT
	{0xa9fe0000, 16}, // 169.254/16
	{0xac100000, 12}, // 172.16/12
	{0xc0a80000, 16}, // 192.168/16
	{0xc0000000, 24}, // 192.0/24
	{0xc6120000, 15}, // 198.18/15
	{0xe0000000, 4},  // >=224
}

func ipv4ToUint(s string) (uint32, bool) {
	parts := strings.Split(s, ".")
	if len(parts) != 4 {
		return 0, false
	}
	var v uint32
	for _, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 || n > 255 {
			return 0, false
		}
		if strings.HasPrefix(p, "0") && len(p) > 1 {
			return 0, false
		} // 拒绝八进制歧义
		v = v<<8 | uint32(n)
	}
	return v, true
}

func isPrivateIP(ip net.IP) bool {
	if v4 := ip.To4(); v4 != nil {
		n := uint32(v4[0])<<24 | uint32(v4[1])<<16 | uint32(v4[2])<<8 | uint32(v4[3])
		for _, r := range privateV4 {
			mask := uint32(0xffffffff) << (32 - r.bits)
			if n&mask == r.base&mask {
				return true
			}
		}
		return false
	}
	if v6 := ip.To16(); v6 != nil {
		// 只放行 2000::/3 全球单播；其余（fc00/fd00、fe80、ff00、::1、::、v4 映射）全拒
		b := v6[0]
		if b&0xe0 == 0x20 {
			return false
		}
		return true
	}
	return true
}

func isPrivateHostname(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal") || strings.HasSuffix(h, ".lan") ||
		strings.HasSuffix(h, ".home.arpa") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return isPrivateIP(ip)
	}
	// 非标准数字写法一律拒
	if reNonStdIP.MatchString(h) {
		return true
	}
	ips, err := net.LookupIP(h)
	if err != nil || len(ips) == 0 {
		return true
	}
	for _, ip := range ips {
		if isPrivateIP(ip) {
			return true
		}
	}
	return false
}

var reNonStdIP = regexp.MustCompile(`^[0-9xX.]+$`)

// assertPublicURL 只放行公网 http/https。
func assertPublicURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, fmt.Errorf("仅支持 http/https")
	}
	if isPrivateHostname(u.Hostname()) {
		return nil, fmt.Errorf("目标地址被拒绝（内网或非法地址）")
	}
	return u, nil
}

// ---------- curl HTTP ----------
type fetchResult struct {
	Status  int
	Headers http.Header
	Body    []byte
	URL     string
}

// curlFetch 用系统 curl 抓取（目标站对 Go/Node TLS 指纹风控，curl 正常）。
// 逐跳重定向，每跳过 guard；method != GET 仅第一跳带 body。
func curlFetch(targetURL string, opts fetchOptions) (*fetchResult, error) {
	if opts.Timeout <= 0 {
		opts.Timeout = 15 * time.Second
	}
	if opts.MaxBytes <= 0 {
		opts.MaxBytes = 32 << 20
	}
	if opts.Redirects <= 0 {
		opts.Redirects = 5
	}

	cur := targetURL
	method := opts.Method
	if method == "" {
		method = "GET"
	}
	bodyToSend := opts.Body
	for hop := 0; hop < opts.Redirects; hop++ {
		if opts.Guard {
			if _, err := assertPublicURL(cur); err != nil {
				return nil, err
			}
		}
		args := []string{"-sS", "--max-time", fmt.Sprintf("%.0f", opts.Timeout.Seconds())}
		if opts.Insecure {
			args = append(args, "-k")
		}
		if opts.Proxy != "" {
			args = append(args, "-x", opts.Proxy)
		}
		for k, v := range opts.Headers {
			args = append(args, "-H", k+": "+v)
		}
		args = append(args, "-D", "-", "-o", "-", "-w", "\n__STATUS__%{http_code}\n__URL__%{url_effective}")
		useMethod := method
		if hop > 0 {
			useMethod = "GET"
			bodyToSend = nil
		}
		if useMethod != "GET" {
			args = append(args, "-X", useMethod)
			if bodyToSend != nil {
				tmp := filepath.Join(os.TempDir(), fmt.Sprintf("veyra-body-%d", time.Now().UnixNano()))
				_ = os.WriteFile(tmp, bodyToSend, 0o600)
				defer os.Remove(tmp)
				args = append(args, "--data-binary", "@"+tmp)
			}
		}
		args = append(args, cur)
		cmd := exec.Command("curl", args...)
		var out bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = io.Discard
		if err := cmd.Run(); err != nil {
			return nil, err
		}
		raw := out.Bytes()
		// 解析尾部标记
		marker := bytes.LastIndex(raw, []byte("\n__STATUS__"))
		if marker < 0 {
			return nil, fmt.Errorf("curl 输出异常")
		}
		headerBody := raw[:marker]
		tail := string(raw[marker:])
		status := 0
		finalURL := cur
		for _, line := range strings.Split(tail, "\n") {
			if strings.HasPrefix(line, "__STATUS__") {
				status, _ = strconv.Atoi(strings.TrimPrefix(line, "__STATUS__"))
			}
			if strings.HasPrefix(line, "__URL__") {
				finalURL = strings.TrimPrefix(line, "__URL__")
			}
		}
		// 分离 headers 与 body：找第一个空行（\r\n\r\n）
		hdrEnd := bytes.Index(headerBody, []byte("\r\n\r\n"))
		hdrs := http.Header{}
		var respBody []byte
		if hdrEnd >= 0 {
			parseHeaders(hdrs, headerBody[:hdrEnd])
			respBody = headerBody[hdrEnd+4:]
		} else {
			respBody = headerBody
		}
		// 重定向
		if status >= 300 && status < 400 {
			loc := hdrs.Get("Location")
			if loc == "" {
				return nil, fmt.Errorf("重定向无 Location")
			}
			next, err := url.Parse(loc)
			if err != nil {
				return nil, err
			}
			cur = next.String()
			continue
		}
		if len(respBody) > opts.MaxBytes {
			respBody = respBody[:opts.MaxBytes]
		}
		return &fetchResult{Status: status, Headers: hdrs, Body: respBody, URL: finalURL}, nil
	}
	return nil, fmt.Errorf("重定向次数过多")
}

func parseHeaders(h http.Header, raw []byte) {
	for _, line := range strings.Split(string(raw), "\r\n") {
		if i := strings.Index(line, ":"); i > 0 {
			h.Set(strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:]))
		}
	}
}

type fetchOptions struct {
	Method    string
	Headers   map[string]string
	Body      []byte
	Proxy     string
	Timeout   time.Duration
	MaxBytes  int
	Redirects int
	Guard     bool
	Insecure  bool
}

func curlText(targetURL string, opts fetchOptions) (string, int, error) {
	fr, err := curlFetch(targetURL, opts)
	if err != nil {
		return "", 0, err
	}
	return string(fr.Body), fr.Status, nil
}

func curlStatusCode(target, proxy string, timeout time.Duration) (int, error) {
	fr, err := curlFetch(target, fetchOptions{Proxy: proxy, Timeout: timeout, Guard: false})
	if err != nil {
		return 0, err
	}
	return fr.Status, nil
}

func debugFetch(target, proxy string) (int, map[string]any, error) {
	u, err := url.Parse(target)
	info := map[string]any{"verdict": "unknown", "attempted": []string{target}}
	if err != nil {
		return 0, info, err
	}
	private := isPrivateHostname(u.Hostname())
	if private {
		info["verdict"] = "private"
		return 0, info, fmt.Errorf("目标为内网地址")
	}
	info["verdict"] = "public"
	fr, err := curlFetch(target, fetchOptions{Proxy: proxy, Timeout: 12 * time.Second, Guard: false})
	if err != nil {
		return 0, info, err
	}
	info["contentType"] = fr.Headers.Get("Content-Type")
	info["bytes"] = len(fr.Body)
	info["cors"] = fr.Headers.Get("Access-Control-Allow-Origin")
	return fr.Status, info, nil
}

func debugSite(target, proxy string) map[string]any {
	resp := map[string]any{"ok": false, "url": target}
	text, status, err := curlText(target, fetchOptions{Proxy: proxy, Timeout: 15 * time.Second})
	if err != nil {
		resp["error"] = err.Error()
		return resp
	}
	resp["ok"] = true
	resp["status"] = status
	resp["bytes"] = len(text)
	imgs := reImgSrc.FindAllStringSubmatch(text, -1)
	var srcs []string
	for _, m := range imgs {
		if len(m) > 1 {
			srcs = append(srcs, m[1])
		}
	}
	resp["imgs"] = srcs
	resp["scriptSrcs"] = reScriptSrc.FindAllStringSubmatch(text, -1)
	return resp
}

var (
	reImgSrc    = regexp.MustCompile(`(?i)<img[^>]+src=["']([^"']+)["']`)
	reScriptSrc = regexp.MustCompile(`(?i)<script[^>]+src=["']([^"']+)["']`)
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

var _ = http.MethodGet
