package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"math/rand"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	otpWindow = 30
	otpDigits = 6
)

var otpMu = &sync.Mutex{}

func initOTP() {
	otpMu.Lock()
	defer otpMu.Unlock()
	d := otpStore.get()
	if d.Secret == "" {
		secret := genBase32Secret(32)
		_ = otpStore.update(func(x *otpData) error {
			x.Secret = secret
			x.LastReset = nowMs()
			x.BoundAt = nil
			return nil
		})
	}
}

func genBase32Secret(n int) string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
	r := rand.New(rand.NewSource(time.Now().UnixNano() ^ int64(randUint32())))
	var b strings.Builder
	for i := 0; i < n; i++ {
		b.WriteByte(alphabet[r.Intn(len(alphabet))])
	}
	return b.String()
}

func randUint32() uint32 {
	return uint32(time.Now().UnixNano()) ^ uint32(rand.Int63())
}

func base32Decode(s string) []byte {
	s = strings.ToUpper(strings.TrimSpace(s))
	dec := base32.StdEncoding.WithPadding(base32.NoPadding)
	b, err := dec.DecodeString(s)
	if err != nil {
		// 尝试补 padding
		for len(s)%8 != 0 {
			s += "="
		}
		b, _ = base32.StdEncoding.DecodeString(s)
	}
	return b
}

func totpCode(secret string, windowOffset int64) string {
	key := base32Decode(secret)
	counter := nowSec()/otpWindow + windowOffset
	var buf [8]byte
	binary.BigEndian.PutUint64(buf[:], uint64(counter))
	h := hmac.New(sha1.New, key)
	_, _ = h.Write(buf[:])
	mac := h.Sum(nil)
	off := mac[len(mac)-1] & 0x0f
	bin := binary.BigEndian.Uint32(mac[off:off+4]) & 0x7fffffff
	return fmt.Sprintf("%0*d", otpDigits, bin%1000000)
}

func verifyOTP(code string) bool {
	code = strings.TrimSpace(code)
	if len(code) != otpDigits {
		return false
	}
	for _, v := range code {
		if v < '0' || v > '9' {
			return false
		}
	}
	secret := otpStore.get().Secret
	if secret == "" {
		return false
	}
	for _, w := range []int64{-1, 0, 1} {
		if subtleEqual(code, totpCode(secret, w)) {
			return true
		}
	}
	return false
}

func subtleEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	var diff byte
	for i := 0; i < len(a); i++ {
		diff |= a[i] ^ b[i]
	}
	return diff == 0
}

func otpauthURI(secret string) string {
	return fmt.Sprintf("otpauth://totp/Veyra%%3Aadmin?secret=%s&issuer=Veyra&algorithm=SHA1&digits=6&period=30", url.QueryEscape(secret))
}

func registerOTPRoutes(r *router) {
	r.GET("/api/otp", func(c *Ctx) {
		if !requireAdmin(c) {
			return
		}
		otpOTPInfo(c)
	})
	r.POST("/api/otp/check", handleOTPCheck)
	r.POST("/api/otp/unbind", handleOTPUnbind)
	r.POST("/api/otp/verify", handleOTPVerify)
}

func otpOTPInfo(c *Ctx) {
	d := otpStore.get()
	bound := d.BoundAt != nil
	expires := int32(otpWindow) - int32(nowSec()%otpWindow)
	res := map[string]any{
		"bound": bound, "window": otpWindow, "digits": otpDigits,
		"lastReset": d.LastReset, "boundAt": d.BoundAt, "expiresIn": expires,
	}
	if !bound {
		res["secret"] = d.Secret
		res["otpauth"] = otpauthURI(d.Secret)
	}
	jsonOK(c, res)
}

func handleOTPCheck(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		Code string `json:"code"`
	}
	_ = c.bodyJSON(&body)
	code := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, body.Code)
	if !verifyOTP(code) {
		jsonErr(c, 400, "动态码不正确")
		return
	}
	now := nowMs()
	_ = otpStore.update(func(d *otpData) error { d.BoundAt = &now; return nil })
	jsonOK(c, map[string]any{"ok": true, "bound": true, "verifiedAt": now})
}

func handleOTPUnbind(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		Code string `json:"code"`
	}
	_ = c.bodyJSON(&body)
	code := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, body.Code)
	if !verifyOTP(code) {
		jsonErr(c, 400, "动态码不正确")
		return
	}
	_ = otpStore.update(func(d *otpData) error { d.BoundAt = nil; return nil })
	jsonOK(c, map[string]any{"ok": true, "bound": false, "secret": otpStore.get().Secret, "otpauth": otpauthURI(otpStore.get().Secret)})
}

func handleOTPVerify(c *Ctx) {
	var body struct {
		Code   string `json:"code"`
		Client string `json:"client"` // desktop/tv = 非纯私人设备；其余（手机/WebUI）不传
	}
	_ = c.bodyJSON(&body)
	t := extractBearer(c.R)
	u := validUserToken(t)
	// 免码判定（后端按开关+角色，不只靠前端）：手机/WebUI 管理员/特权组/已解锁照旧免码；
	// 桌面/电视默认仍要验码（issue #39 现行规矩），管理员面板开关打开后才免。
	shared := body.Client == "desktop" || body.Client == "tv" || body.Client == "tvlegacy"
	exempt := u != nil && (u.Role == "admin" || u.Role == "vip" || u.HuangguoUnlocked) &&
		(!shared || settingsStore.get().PrivateOtpExemptShared)
	if exempt {
		u.HuangguoUnlocked = true
		_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[u.ID] = u; return nil })
		jsonOK(c, map[string]any{"ok": true, "unlocked": true})
		return
	}
	code := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, body.Code)
	if !verifyOTP(code) {
		jsonErr(c, 400, "动态码不正确")
		return
	}
	if u != nil {
		u.HuangguoUnlocked = true
		_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[u.ID] = u; return nil })
	}
	jsonOK(c, map[string]any{"ok": true, "unlocked": u != nil})
}

// 确保 http 包被引用（上面用到 http 通过 Ctx 间接，这里占位）
var _ = http.MethodGet
