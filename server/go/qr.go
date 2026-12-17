package main

import (
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	qrcode "github.com/skip2/go-qrcode"
)

const qrTTLMS = 5 * 60 * 1000

type qrSession struct {
	Code         string
	CreatedAt    int64
	GrantedToken string
	Status       string
	URL          string
	Scheme       string
	GrantedUser  map[string]any
}

var (
	qrSessions = map[string]*qrSession{}
	qrMu       = &sync.Mutex{}
)

func registerQRRoutes(r *router) {
	r.POST("/api/qr/start", handleQRStart)
	r.GET("/api/qr/image", handleQRImage)
	r.POST("/login", handleQRConfirm)
	r.GET("/api/qr/poll", handleQRPoll)
}

func qrHostOf(c *Ctx) (host, port, scheme string) {
	var body struct {
		Protocol string `json:"protocol"`
		Host     string `json:"host"`
	}
	_ = c.bodyJSON(&body)
	scheme = body.Protocol
	hostport := body.Host
	if scheme == "" {
		if p := c.R.Header.Get("X-Forwarded-Proto"); p != "" {
			scheme = p
		} else if c.R.TLS != nil {
			scheme = "https"
		} else {
			scheme = "http"
		}
	}
	scheme = strings.TrimSuffix(scheme, ":")
	if hostport == "" {
		hostport = c.R.Header.Get("X-Forwarded-Host")
	}
	if hostport == "" {
		hostport = c.R.Host
	}
	// 拆 host / port，兼容 IPv6 [::1]:port
	if h, p, err := net.SplitHostPort(hostport); err == nil {
		host, port = h, p
	} else {
		host = hostport
		if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
			host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
		}
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return
}

func handleQRStart(c *Ctx) {
	t := randHex(16)
	code := fmt.Sprintf("%06d", 100000+int(randIntn(900000)))
	host, port, scheme := qrHostOf(c)
	u := fmt.Sprintf("veyra://tv-login?h=%s&p=%s&s=%s&t=%s&c=%s&n=%s",
		url.QueryEscape(host), url.QueryEscape(port), url.QueryEscape(scheme),
		url.QueryEscape(t), url.QueryEscape(code), url.QueryEscape("Veyra 网页版"))
	sess := &qrSession{Code: code, CreatedAt: nowMs(), Status: "pending", URL: u, Scheme: scheme}
	qrMu.Lock()
	// 清理过期
	now := nowMs()
	for k, s := range qrSessions {
		if now-s.CreatedAt > qrTTLMS {
			delete(qrSessions, k)
		}
	}
	qrSessions[t] = sess
	qrMu.Unlock()
	jsonOK(c, map[string]any{
		"t": t, "url": u, "code": code, "host": host, "port": port,
		"scheme": scheme, "expiresIn": 300,
	})
}

func handleQRImage(c *Ctx) {
	t := c.query("t")
	qrMu.Lock()
	sess := qrSessions[t]
	expired := sess == nil || nowMs()-sess.CreatedAt > qrTTLMS
	if expired {
		delete(qrSessions, t)
	}
	qrMu.Unlock()
	if expired {
		writeJSON(c.W, 404, map[string]any{"error": "expired"})
		return
	}
	png, err := qrcode.Encode(sess.URL, qrcode.Medium, 220)
	if err != nil {
		jsonErr(c, 500, "二维码生成失败")
		return
	}
	c.W.Header().Set("Content-Type", "image/png")
	c.W.Header().Set("Cache-Control", "no-store")
	_, _ = c.W.Write(png)
}

func handleQRConfirm(c *Ctx) {
	t := c.query("t")
	qrMu.Lock()
	sess := qrSessions[t]
	if sess != nil && nowMs()-sess.CreatedAt > qrTTLMS {
		delete(qrSessions, t)
		sess = nil
	}
	qrMu.Unlock()
	if sess == nil {
		writeJSON(c.W, 403, map[string]any{"ok": false, "error": "session"})
		return
	}
	var body struct {
		Code   string `json:"code"`
		Token  string `json:"token"`
		Server string `json:"server"`
		User   any    `json:"user"`
	}
	_ = c.bodyJSON(&body)
	if body.Code != sess.Code {
		writeJSON(c.W, 403, map[string]any{"ok": false, "error": "code"})
		return
	}
	u := validUserToken(body.Token)
	if u == nil {
		writeJSON(c.W, 400, map[string]any{"ok": false, "error": "user"})
		return
	}
	nt := issueToken(u.ID)
	qrMu.Lock()
	sess.GrantedToken = nt
	sess.GrantedUser = publicUser(u)
	sess.Status = "ok"
	qrMu.Unlock()
	jsonOK(c, map[string]any{"ok": true})
}

func handleQRPoll(c *Ctx) {
	t := c.query("t")
	qrMu.Lock()
	sess := qrSessions[t]
	if sess != nil && nowMs()-sess.CreatedAt > qrTTLMS {
		delete(qrSessions, t)
		sess = nil
	}
	if sess != nil && sess.Status == "ok" {
		delete(qrSessions, t) // 一次性消费
		qrMu.Unlock()
		jsonOK(c, map[string]any{"status": "ok", "token": sess.GrantedToken, "user": sess.GrantedUser})
		return
	}
	qrMu.Unlock()
	if sess == nil {
		jsonOK(c, map[string]any{"status": "expired"})
		return
	}
	jsonOK(c, map[string]any{"status": "pending"})
}

func randIntn(n int) int {
	if n <= 0 {
		return 0
	}
	return int(uint64(time.Now().UnixNano()) % uint64(n))
}

var _ = http.MethodPost
var _ = strconv.Itoa
