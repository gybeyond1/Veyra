package main

import (
	"net/http"
	"sort"
	"strings"
	"time"
)

func registerAdminRoutes(r *router) {
	r.GET("/api/admin/users", handleAdminUsers)
	r.PUT("/api/admin/users/:id/role", handleAdminUserRole)
	r.DELETE("/api/admin/users/:id", handleAdminUserDelete)
	r.GET("/api/stats", handleStats)
	r.GET("/api/admin/settings", handleAdminGetSettings)
	r.PUT("/api/admin/settings", handleAdminSetSettings)
	r.POST("/api/admin/proxy-test", handleProxyTest)
	r.GET("/api/debug/proxy", handleDebugProxy)
	r.GET("/api/debug/site", handleDebugSite)
}

func handleAdminUsers(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	type row struct {
		ID               string `json:"id"`
		Username         string `json:"username"`
		Password         string `json:"password"`
		Device           string `json:"device"`
		Role             string `json:"role"`
		HuangguoUnlocked bool   `json:"huangguoUnlocked"`
		Avatar           any    `json:"avatar"`
		CreatedAt        int64  `json:"createdAt"`
		UpdatedAt        int64  `json:"updatedAt"`
	}
	var rows []row
	for _, u := range usersStore.get() {
		rows = append(rows, row{u.ID, u.Username, u.PasswordPlain, u.Device, u.Role, u.HuangguoUnlocked, u.Avatar, u.CreatedAt, u.UpdatedAt})
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].CreatedAt < rows[j].CreatedAt })
	jsonOK(c, map[string]any{"users": rows})
}

func handleAdminUserRole(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	id := c.param("id")
	var body struct {
		Role string `json:"role"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if body.Role != "admin" && body.Role != "vip" && body.Role != "user" {
		jsonErr(c, 400, "角色非法")
		return
	}
	u := usersStore.get()[id]
	if u == nil {
		jsonErr(c, 404, "用户不存在")
		return
	}
	u.Role = body.Role
	u.UpdatedAt = nowMs()
	_ = usersStore.update(func(m *map[string]*userRecord) error { (*m)[id] = u; return nil })
	jsonOK(c, map[string]any{"ok": true, "user": publicUser(u)})
}

func handleAdminUserDelete(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	id := c.param("id")
	if usersStore.get()[id] == nil {
		jsonErr(c, 404, "用户不存在")
		return
	}
	_ = usersStore.update(func(m *map[string]*userRecord) error { delete(*m, id); return nil })
	_ = sessionsStore.update(func(m *map[string]*sessionRecord) error {
		for t, s := range *m {
			if s.UserID == id {
				delete(*m, t)
			}
		}
		return nil
	})
	// 删头像
	_ = removeFile(cfg.DataDir + "/avatars/" + id + ".jpg")
	jsonOK(c, map[string]any{"ok": true})
}

func handleStats(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	jsonOK(c, map[string]any{
		"service": "veyra-backend", "status": "ok", "registerOpen": settingsStore.get().RegisterOpen,
	})
}

func handleAdminGetSettings(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	s := settingsStore.get()
	jsonOK(c, map[string]any{
		"registerOpen": s.RegisterOpen, "backendProxy": s.BackendProxy, "downloadChannels": s.DownloadChannels,
	})
}

func handleAdminSetSettings(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		RegisterOpen     *bool           `json:"registerOpen"`
		BackendProxy     *string         `json:"backendProxy"`
		DownloadChannels map[string]bool `json:"downloadChannels"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if body.BackendProxy != nil {
		p := strings.TrimSpace(*body.BackendProxy)
		if p != "" && !strings.HasPrefix(p, "http://") && !strings.HasPrefix(p, "https://") && !strings.HasPrefix(p, "socks5:") {
			jsonErr(c, 400, "代理地址需为 http/https/socks5")
			return
		}
	}
	_ = settingsStore.update(func(s *settingsData) error {
		if body.RegisterOpen != nil {
			s.RegisterOpen = *body.RegisterOpen
		}
		if body.BackendProxy != nil {
			s.BackendProxy = *body.BackendProxy
		}
		if body.DownloadChannels != nil {
			if s.DownloadChannels == nil {
				s.DownloadChannels = map[string]bool{}
			}
			for k, v := range body.DownloadChannels {
				s.DownloadChannels[k] = v
			}
		}
		if s.DownloadChannels == nil {
			s.DownloadChannels = map[string]bool{}
		}
		return nil
	})
	s := settingsStore.get()
	jsonOK(c, map[string]any{
		"ok": true, "registerOpen": s.RegisterOpen, "backendProxy": s.BackendProxy, "downloadChannels": s.DownloadChannels,
	})
}

func handleProxyTest(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		Proxy string `json:"proxy"`
	}
	_ = c.bodyJSON(&body)
	proxy := strings.TrimSpace(body.Proxy)
	if proxy == "" {
		proxy = settingsStore.get().BackendProxy
	}
	target := "https://www.google.com/generate_204"
	start := time.Now()
	code, err := curlStatusCode(target, proxy, 12*time.Second)
	if err != nil {
		jsonOK(c, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	jsonOK(c, map[string]any{"ok": true, "target": target, "code": code, "ms": time.Since(start).Milliseconds()})
}

func handleDebugProxy(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	target := c.query("url")
	if target == "" {
		jsonErr(c, 400, "url 必填")
		return
	}
	code, info, err := debugFetch(target, settingsStore.get().BackendProxy)
	if err != nil {
		jsonOK(c, map[string]any{"ok": false, "error": err.Error(), "verdict": info["verdict"], "target": target})
		return
	}
	info["ok"] = true
	info["target"] = target
	info["status"] = code
	jsonOK(c, info)
}

func handleDebugSite(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	target := c.query("url")
	if target == "" {
		jsonErr(c, 400, "url 必填")
		return
	}
	_ = http.MethodGet
	jsonOK(c, debugSite(target, settingsStore.get().BackendProxy))
}

func removeFile(p string) error { return osRemove(p) }
