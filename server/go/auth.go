package main

import (
	"bytes"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"image/jpeg"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"

	"golang.org/x/crypto/scrypt"
)

const (
	tokenTTLMS  = 90 * 24 * 3600 * 1000
	adminTTLMS  = 8 * 3600 * 1000
	regWindowMS = 10 * 60 * 1000
	regLimit    = 5
)

var (
	usernameRE  = regexp.MustCompile(`^[A-Za-z0-9_]{3,24}$`)
	regAttempts = map[string][]int64{}
	regMu       = &sync.Mutex{}
)

// ---------- 密码 ----------
func hashPassword(pass, salt string) (string, error) {
	// 必须与 Node crypto.scrypt(password, salt, 64) 完全一致：
	// Node 把 salt 当作普通字符串，scrypt 直接使用其 UTF-8 字节，不做 hex 解码。
	// 老账号的 salt 是 randomBytes(16).toString('hex') 得到的 32 位十六进制字符串，
	// 这里若 hex.DecodeString 会得到 16 字节，导致全部老用户无法登录。
	dk, err := scrypt.Key([]byte(pass), []byte(salt), 16384, 8, 1, 64)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(dk), nil
}

func checkPassword(u *userRecord, pass string) bool {
	want, err := hex.DecodeString(u.Password)
	if err != nil {
		return false
	}
	got, err := hashPassword(pass, u.Salt)
	if err != nil {
		return false
	}
	have, err := hex.DecodeString(got)
	if err != nil || len(have) != len(want) {
		return false
	}
	return subtle.ConstantTimeCompare(have, want) == 1
}

// ---------- 会话 ----------
func issueToken(userID string) string {
	t := randHex(32)
	now := nowMs()
	_ = sessionsStore.update(func(m *map[string]*sessionRecord) error {
		(*m)[t] = &sessionRecord{UserID: userID, CreatedAt: now, LastSeen: now}
		return nil
	})
	return t
}

// touchSession 刷新会话活跃时间：内存里立刻更新，落盘走防抖合并
// （原版 touchSession + markDirty 同语义）。30 秒内的重复活跃不重复标脏，
// 免得心跳/轮询把 sessions.json 写个不停；过期判定以内存值为准，不受影响。
func touchSession(token string) {
	if token == "" || sessionsStore == nil {
		return
	}
	now := nowMs()
	stale := false
	sessionsStore.view(func(m *map[string]*sessionRecord) {
		if s := (*m)[token]; s != nil && now-s.LastSeen > 30_000 {
			stale = true
		}
	})
	if !stale {
		return
	}
	sessionsStore.mutate(func(m *map[string]*sessionRecord) {
		if s := (*m)[token]; s != nil && now-s.LastSeen > 30_000 {
			s.LastSeen = now
		}
	})
}

// sessionExpired 90 天不活跃即过期（原版 TOKEN_TTL_MS + 启动清理）。
// lastSeen 缺失的老会话用 createdAt 兜底，两者都没有则不判过期（宁可放行不误踢）。
func sessionExpired(s *sessionRecord, now int64) bool {
	last := s.LastSeen
	if last == 0 {
		last = s.CreatedAt
	}
	return last > 0 && now-last > tokenTTLMS
}

// pruneExpiredSessions 启动时清掉过期会话（原版 pruneSessions）。
func pruneExpiredSessions() {
	if sessionsStore == nil {
		return
	}
	now := nowMs()
	changed := false
	_ = sessionsStore.update(func(m *map[string]*sessionRecord) error {
		for token, s := range *m {
			if s == nil || sessionExpired(s, now) {
				delete(*m, token)
				changed = true
			}
		}
		return nil
	})
	_ = changed
}

func validUserToken(token string) *userRecord {
	if token == "" {
		return nil
	}
	s := sessionsStore.get()[token]
	if s == nil {
		return nil
	}
	if sessionExpired(s, nowMs()) {
		// 过期即删：不删的话它会一直留在 sessions.json 里，重启清理前每次校验都走一遍。
		sessionsStore.mutate(func(m *map[string]*sessionRecord) { delete(*m, token) })
		return nil
	}
	u := usersStore.get()[s.UserID]
	if u == nil {
		return nil
	}
	return u
}

// auth 中间件：账号 token。校验通过即刷新活跃时间——活跃用户永不过期，
// 90 天没打开过才失效（原版 auth 里 touchSession 同语义）。
func auth(c *Ctx) bool {
	t := extractBearer(c.R)
	u := validUserToken(t)
	if u == nil {
		jsonErr(c, 401, "登录已失效，请重新登录")
		return false
	}
	touchSession(t)
	c.User = u
	c.Token = t
	return true
}

// initAdminSessions 载入未过期的 admin 会话。
func initAdminSessions() {
	adminMu.Lock()
	defer adminMu.Unlock()
	adminSessions = map[string]int64{}
	var raw map[string]int64
	if readJSON(filepath.Join(cfg.DataDir, "admin-sessions.json"), &raw) {
		now := nowMs()
		for k, exp := range raw {
			if exp > now {
				adminSessions[k] = exp
			}
		}
	}
}

func saveAdminSessions() {
	adminMu.Lock()
	cp := map[string]int64{}
	for k, v := range adminSessions {
		cp[k] = v
	}
	adminMu.Unlock()
	_ = writeJSONAtomic(filepath.Join(cfg.DataDir, "admin-sessions.json"), cp)
}

var adminSessionsSavedAt int64

func validAdminToken(token string, slide bool) bool {
	if token == "" || cfg.AdminPass == "" {
		return false
	}
	now := nowMs()
	adminMu.Lock()
	exp, ok := adminSessions[token]
	if !ok || now > exp {
		delete(adminSessions, token)
		adminMu.Unlock()
		return false
	}
	needSave := false
	if slide {
		adminSessions[token] = now + adminTTLMS
		// 滑动续期也要落盘（节流到 1 分钟一次）：只续内存的话后端一重启，
		// 管理会话就按签发时的旧 expiry 过期，等于活跃管理员被踢回登录页。
		if now-adminSessionsSavedAt > 60_000 {
			adminSessionsSavedAt = now
			needSave = true
		}
	}
	adminMu.Unlock()
	if needSave {
		saveAdminSessions()
	}
	return true
}

func issueAdminToken() string {
	t := randHex(32)
	adminMu.Lock()
	adminSessions[t] = nowMs() + adminTTLMS
	adminMu.Unlock()
	saveAdminSessions()
	return t
}

func requireAdmin(c *Ctx) bool {
	t := extractBearer(c.R)
	if !validAdminToken(t, true) {
		jsonErr(c, 401, "管理员未登录或会话已过期")
		return false
	}
	return true
}

// downloadActor 兼容 admin token 或任意账号 token。
func downloadActor(c *Ctx) *actorInfo {
	t := extractBearer(c.R)
	if validAdminToken(t, true) {
		return &actorInfo{Owner: "admin", IsAdmin: true}
	}
	if u := validUserToken(t); u != nil {
		touchSession(t)
		return &actorInfo{Owner: u.ID, IsAdmin: u.Role == "admin", UserID: u.ID, User: u}
	}
	return nil
}

func clientIP(r *http.Request) string {
	if x := r.Header.Get("X-Forwarded-For"); x != "" {
		return strings.TrimSpace(strings.Split(x, ",")[0])
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// ---------- 路由 ----------
func registerAccountRoutes(r *router) {
	r.POST("/api/register", handleRegister)
	r.POST("/api/login", handleLogin)
	r.GET("/api/me", handleMe)
	r.POST("/api/logout", handleLogout)
	r.POST("/api/change-password", handleChangePassword)
	r.POST("/api/avatar", handleAvatarUpload)
	r.GET("/api/avatar/:name", handleAvatarGet)
	r.POST("/api/admin/login", handleAdminLogin)
	r.GET("/api/admin/session", func(c *Ctx) {
		if requireAdmin(c) {
			jsonOK(c, map[string]any{"ok": true})
		}
	})
	r.POST("/api/admin/logout", func(c *Ctx) {
		if !requireAdmin(c) {
			return
		}
		t := extractBearer(c.R)
		adminMu.Lock()
		delete(adminSessions, t)
		adminMu.Unlock()
		saveAdminSessions()
		jsonOK(c, map[string]any{"ok": true})
	})
}

func handleRegister(c *Ctx) {
	// 限流
	ip := clientIP(c.R)
	regMu.Lock()
	now := nowMs()
	arr := regAttempts[ip]
	kept := arr[:0]
	for _, t := range arr {
		if now-t < regWindowMS {
			kept = append(kept, t)
		}
	}
	regAttempts[ip] = kept
	regMu.Unlock()
	if len(kept) >= regLimit {
		jsonErr(c, 429, "注册太频繁，请稍后再试")
		return
	}
	regMu.Lock()
	regAttempts[ip] = append(regAttempts[ip], now)
	regMu.Unlock()

	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Device   string `json:"device"`
		Code     string `json:"code"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	body.Username = strings.TrimSpace(body.Username)
	if !usernameRE.MatchString(body.Username) {
		jsonErr(c, 400, "用户名需 3-24 位字母数字下划线")
		return
	}
	if body.Password == "" {
		jsonErr(c, 400, "密码不能为空")
		return
	}
	if !verifyOTP(body.Code) {
		jsonErr(c, 401, "注册需要管理员动态码")
		return
	}
	if !settingsStore.get().RegisterOpen {
		jsonErr(c, 403, "注册已关闭")
		return
	}
	var user *userRecord
	for _, u := range usersStore.get() {
		if u.Username == body.Username {
			user = u
			break
		}
	}
	if user != nil {
		jsonErr(c, 409, "用户名已存在")
		return
	}

	salt := randHex(16)
	hash, err := hashPassword(body.Password, salt)
	if err != nil {
		jsonErr(c, 500, "内部错误")
		return
	}
	u := &userRecord{
		ID: randHex(12), Username: body.Username, Password: hash, Salt: salt,
		PasswordPlain: body.Password, Device: body.Device, Role: "user",
		Avatar: nil, CreatedAt: now, UpdatedAt: now,
	}
	_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[u.ID] = u; return nil })
	token := issueToken(u.ID)
	writeJSON(c.W, 201, map[string]any{"token": token, "user": publicUser(u)})
}

func handleLogin(c *Ctx) {
	var body struct {
		Username string `json:"username"`
		Password string `json:"password"`
		Device   string `json:"device"`
	}
	if c.bodyJSON(&body) != nil || body.Password == "" {
		jsonErr(c, 401, "账号或密码错误")
		return
	}
	var found *userRecord
	for _, u := range usersStore.get() {
		if u.Username == body.Username {
			found = u
			break
		}
	}
	if found == nil || !checkPassword(found, body.Password) {
		jsonErr(c, 401, "账号或密码错误")
		return
	}
	if body.Device != "" && body.Device != found.Device {
		found.Device = body.Device
		found.UpdatedAt = nowMs()
		_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[found.ID] = found; return nil })
	}
	token := issueToken(found.ID)
	// 登录清除该账号设备的撤销标记（没标记就不写盘，登录是热路径）
	hasRevoked := false
	devicesStore.view(func(d *devicesData) {
		for _, rev := range d.Revoked {
			if rev != nil && rev.UserID == found.ID {
				hasRevoked = true
				break
			}
		}
	})
	if hasRevoked {
		_ = devicesStore.update(func(d *devicesData) error {
			for id, rev := range d.Revoked {
				if rev != nil && rev.UserID == found.ID {
					delete(d.Revoked, id)
				}
			}
			return nil
		})
	}
	jsonOK(c, map[string]any{"token": token, "user": publicUser(found)})
}

func handleMe(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"user": publicUser(c.User)})
}

func handleLogout(c *Ctx) {
	if !auth(c) {
		return
	}
	t := c.Token
	_ = sessionsStore.update(func(m *map[string]*sessionRecord) error { delete(*m, t); return nil })
	c.W.WriteHeader(http.StatusNoContent)
}

func handleChangePassword(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		OldPassword string `json:"oldPassword"`
		NewPassword string `json:"newPassword"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if !checkPassword(c.User, body.OldPassword) {
		jsonErr(c, 400, "旧密码错误")
		return
	}
	if body.NewPassword == "" {
		jsonErr(c, 400, "新密码不能为空")
		return
	}
	if body.NewPassword == body.OldPassword {
		jsonErr(c, 400, "新密码不能与旧密码相同")
		return
	}
	salt := randHex(16)
	hash, err := hashPassword(body.NewPassword, salt)
	if err != nil {
		jsonErr(c, 500, "内部错误")
		return
	}
	u := c.User
	u.Salt = salt
	u.Password = hash
	u.PasswordPlain = body.NewPassword
	u.UpdatedAt = nowMs()
	_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[u.ID] = u; return nil })
	// 旧 token 失效，签新 token
	_ = sessionsStore.update(func(m *map[string]*sessionRecord) error { delete(*m, c.Token); return nil })
	token := issueToken(u.ID)
	jsonOK(c, map[string]any{"token": token, "user": publicUser(u)})
}

func handleAvatarUpload(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		Data string `json:"data"`
	}
	if c.bodyJSON(&body) != nil || body.Data == "" {
		jsonErr(c, 400, "头像数据为空")
		return
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(body.Data, "data:image/jpeg;base64,"))
	if err != nil || len(raw) == 0 || len(raw) > 512*1024 {
		jsonErr(c, 400, "头像过大或格式错误")
		return
	}
	if len(raw) < 3 || raw[0] != 0xff || raw[1] != 0xd8 || raw[2] != 0xff {
		jsonErr(c, 400, "仅支持 JPEG 头像")
		return
	}
	if _, err := jpeg.Decode(bytes.NewReader(raw)); err != nil {
		jsonErr(c, 400, "非法的 JPEG")
		return
	}
	p := filepath.Join(cfg.DataDir, "avatars", c.User.ID+".jpg")
	if os.WriteFile(p, raw, 0o644) != nil {
		jsonErr(c, 500, "保存失败")
		return
	}
	c.User.Avatar = "/api/avatar/" + c.User.ID + ".jpg?v=" + toString(nowMs())
	c.User.UpdatedAt = nowMs()
	_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[c.User.ID] = c.User; return nil })
	jsonOK(c, map[string]any{"user": publicUser(c.User)})
}

func handleAvatarGet(c *Ctx) {
	name := c.param("name")
	if !regexp.MustCompile(`^[a-f0-9]{24}\.jpg$`).MatchString(name) {
		http.NotFound(c.W, c.R)
		return
	}
	p := filepath.Join(cfg.DataDir, "avatars", name)
	c.W.Header().Set("Content-Type", "image/jpeg")
	c.W.Header().Set("Cache-Control", "private, max-age=3600")
	http.ServeFile(c.W, c.R, p)
}

func handleAdminLogin(c *Ctx) {
	if cfg.AdminPass == "" {
		jsonErr(c, 503, "管理员密码未配置")
		return
	}
	var body struct {
		Password string `json:"password"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 401, "密码错误")
		return
	}
	if subtle.ConstantTimeCompare([]byte(body.Password), []byte(cfg.AdminPass)) != 1 {
		jsonErr(c, 401, "密码错误")
		return
	}
	jsonOK(c, map[string]any{"token": issueAdminToken()})
}
