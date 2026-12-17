package main

import (
	"bufio"
	"bytes"
	"context"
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

// isLiteralPrivateHost 只判字面地址（IP/localhost/内网后缀），不做 DNS 解析。
// 媒体令牌已用主机集合限死目标，再叠 DNS guard 会被 fake-IP 环境（198.18/15）
// 误杀正常 CDN；但清单里塞进来的字面内网地址必须拒，不能当跳板。
func isLiteralPrivateHost(host string) bool {
	h := strings.ToLower(strings.Trim(host, "[]"))
	if h == "" || h == "localhost" || strings.HasSuffix(h, ".local") ||
		strings.HasSuffix(h, ".internal") || strings.HasSuffix(h, ".lan") ||
		strings.HasSuffix(h, ".home.arpa") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return isPrivateIP(ip)
	}
	return reNonStdIP.MatchString(h)
}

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
		hasUA := false
		for k, v := range opts.Headers {
			if strings.EqualFold(k, "User-Agent") {
				hasUA = true
			}
			args = append(args, "-H", k+": "+v)
		}
		if !hasUA {
			// 上游对 curl 默认 UA 风控/回空（红果分类页实测），统一带浏览器 UA
			args = append(args, "-A", "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36")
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
		out := &cappedBuffer{cap: opts.MaxBytes + (256 << 10)}
		cmd.Stdout = out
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
		// 分离 headers 与 body。经代理时 curl -D 会先吐 CONNECT 的
		// "HTTP/1.1 200 Connection Established" 头块，再吐真实响应头；
		// 100 Continue 同理。逐块剥掉，只认最后一块真实头。
		hdrs := http.Header{}
		respBody := headerBody
		for {
			hdrEnd := bytes.Index(respBody, []byte("\r\n\r\n"))
			if hdrEnd < 0 {
				break
			}
			block := respBody[:hdrEnd]
			first := string(block)
			if i := strings.Index(first, "\r\n"); i >= 0 {
				first = first[:i]
			}
			rest := respBody[hdrEnd+4:]
			if strings.Contains(strings.ToLower(first), "connection established") || strings.HasPrefix(first, "HTTP/1.1 100") || strings.HasPrefix(first, "HTTP/2 100") {
				respBody = rest
				continue
			}
			parseHeaders(hdrs, block)
			respBody = rest
			break
		}
		// 重定向
		if status >= 300 && status < 400 {
			loc := hdrs.Get("Location")
			if loc == "" {
				return nil, fmt.Errorf("重定向无 Location")
			}
			base, berr := url.Parse(cur)
			if berr != nil {
				return nil, berr
			}
			next, err := url.Parse(loc)
			if err != nil {
				return nil, err
			}
			cur = base.ResolveReference(next).String()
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
	Method  string
	Headers map[string]string
	Body    []byte
	Proxy   string
	Timeout time.Duration
	// HeadTimeout 只限流式转发的响应头到达时间：直连挂住时尽快换代理，
	// 又不误杀已经开始传的大文件（Timeout 是 curl 的总时长）。
	HeadTimeout time.Duration
	MaxBytes    int
	Redirects   int
	Guard       bool
	Insecure    bool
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

// cappedBuffer 只保留 cap 字节，超出丢弃，避免大响应先全量进内存再截断。
type cappedBuffer struct {
	buf bytes.Buffer
	cap int
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if remain := c.cap - c.buf.Len(); remain > 0 {
		if len(p) > remain {
			c.buf.Write(p[:remain])
		} else {
			c.buf.Write(p)
		}
	}
	return len(p), nil
}
func (c *cappedBuffer) Bytes() []byte { return c.buf.Bytes() }

// ---------- 流式转发（媒体代理专用，不全量进内存） ----------
var streamSem = make(chan struct{}, 8)

// streamResult 是流式转发先审后放行的结果：Committed 为真表示响应头已写出、
// body 已（或正在）转发；为假时 Status/Headers 是上游响应，调用方还没写任何字节，
// 可以换代理重试或改回 JSON 错误。
type streamResult struct {
	Status    int
	Headers   http.Header
	URL       string // 最后一跳地址
	Committed bool
}

// curlStream 用 curl -i 流式转发：先读响应头，定状态/类型后 32KB 块边读边写边刷。
// 重定向逐跳跟随（相对 Location 用 ResolveReference），每跳过 SSRF guard。
func curlStream(w http.ResponseWriter, r *http.Request, targetURL string, opts fetchOptions) error {
	_, err := curlStreamChecked(w, r, targetURL, opts, nil)
	return err
}

// curlStreamChecked 同 curlStream，但 decide 非空时先审响应头：返回 false 就
// 掐掉上游、不写任何字节，把状态交回调用方（私密源分片 403/5xx 换代理重试靠它）。
// decide 返回 true 前可往 w 上预置响应头（如按扩展名纠正 Content-Type），
// 内部只补没设过的转发头。
func curlStreamChecked(w http.ResponseWriter, r *http.Request, targetURL string, opts fetchOptions, decide func(status int, hdrs http.Header) bool) (*streamResult, error) {
	select {
	case streamSem <- struct{}{}:
		defer func() { <-streamSem }()
	case <-r.Context().Done():
		return nil, r.Context().Err()
	}
	if opts.Redirects <= 0 {
		opts.Redirects = 5
	}
	cur := targetURL
	for hop := 0; hop < opts.Redirects; hop++ {
		if opts.Guard {
			if _, err := assertPublicURL(cur); err != nil {
				return nil, err
			}
		}
		args := []string{"-sS", "-i"}
		if opts.Timeout > 0 {
			args = append(args, "--max-time", fmt.Sprintf("%.0f", opts.Timeout.Seconds()))
		}
		if opts.Insecure {
			args = append(args, "-k")
		}
		if opts.Proxy != "" {
			args = append(args, "-x", opts.Proxy)
		}
		hasUA := false
		for k, v := range opts.Headers {
			if strings.EqualFold(k, "User-Agent") {
				hasUA = true
			}
			args = append(args, "-H", k+": "+v)
		}
		if !hasUA {
			args = append(args, "-A", "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36")
		}
		args = append(args, cur)
		ctx := r.Context()
		cmd := exec.CommandContext(ctx, "curl", args...)
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		cmd.Stderr = io.Discard
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		br := bufio.NewReaderSize(stdout, 32<<10)
		var headTimer *time.Timer
		if opts.HeadTimeout > 0 {
			headTimer = time.AfterFunc(opts.HeadTimeout, func() { _ = cmd.Process.Kill() })
		}
		status, hdrs, herr := readHTTPHead(br)
		if headTimer != nil {
			headTimer.Stop()
		}
		if herr != nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			return nil, herr
		}
		if status >= 300 && status < 400 && hdrs.Get("Location") != "" {
			base, _ := url.Parse(cur)
			next, perr := url.Parse(hdrs.Get("Location"))
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			if perr != nil || base == nil {
				return nil, fmt.Errorf("重定向 Location 无效")
			}
			cur = base.ResolveReference(next).String()
			continue
		}
		result := &streamResult{Status: status, Headers: hdrs, URL: cur}
		if decide != nil && !decide(status, hdrs) {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			return result, nil
		}
		for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"} {
			if v := hdrs.Get(k); v != "" && w.Header().Get(k) == "" {
				w.Header().Set(k, v)
			}
		}
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", "application/octet-stream")
		}
		w.WriteHeader(status)
		result.Committed = true
		flusher, _ := w.(http.Flusher)
		buf := make([]byte, 32<<10)
		for {
			n, rerr := br.Read(buf)
			if n > 0 {
				if _, werr := w.Write(buf[:n]); werr != nil {
					_ = cmd.Process.Kill()
					_ = cmd.Wait()
					return result, nil // 客户端断开，正常收尾
				}
				if flusher != nil {
					flusher.Flush()
				}
			}
			if rerr != nil {
				break
			}
		}
		_ = cmd.Wait()
		return result, nil
	}
	return nil, fmt.Errorf("重定向次数过多")
}

func readHTTPHead(br *bufio.Reader) (int, http.Header, error) {
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return 0, nil, err
		}
		parts := strings.Fields(strings.TrimSpace(line))
		if len(parts) < 2 || !strings.HasPrefix(parts[0], "HTTP/") {
			return 0, nil, fmt.Errorf("上游响应头异常: %s", strings.TrimSpace(line))
		}
		status, _ := strconv.Atoi(parts[1])
		hdrs := http.Header{}
		for {
			hl, err := br.ReadString('\n')
			if err != nil {
				return 0, nil, err
			}
			hl = strings.TrimRight(hl, "\r\n")
			if hl == "" {
				break
			}
			if i := strings.Index(hl, ":"); i > 0 {
				hdrs.Add(strings.TrimSpace(hl[:i]), strings.TrimSpace(hl[i+1:]))
			}
		}
		if status == 100 || strings.Contains(strings.ToLower(line), "connection established") {
			continue
		}
		return status, hdrs, nil
	}
}

var _ = context.Background
