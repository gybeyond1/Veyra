package main

import (
	"encoding/json"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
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
	r.POST("/api/admin/fetch-test", handleFetchTest)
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

// deleteUserCascade 删账号的全部关联数据。原版只删会话/片单/头像，
// 设备、预约、远程存储、下载任务会变成无主孤儿：设备心跳拿旧 token 进不来，
// 但管理台设备列表/下载总览里还挂着这个已删账号，存储里还留着他的口令。
// 下载任务只删记录不删文件：任务目录按剧名共享（同名剧多账号共用一个目录），
// 删目录会把别人下好的分集一起带走；文件留给管理员手动清理。
func deleteUserCascade(id string) {
	_ = usersStore.update(func(m *map[string]*userRecord) error { delete(*m, id); return nil })
	_ = sessionsStore.update(func(m *map[string]*sessionRecord) error {
		for t, s := range *m {
			if s != nil && s.UserID == id {
				delete(*m, t)
			}
		}
		return nil
	})
	if libraryStore != nil {
		_ = libraryStore.update(func(m *map[string]any) error { delete(*m, id); return nil })
	}
	if reservStore != nil {
		_ = reservStore.update(func(m *map[string]any) error { delete(*m, id); return nil })
	}
	if devicesStore != nil {
		_ = devicesStore.update(func(d *devicesData) error {
			gone := map[string]bool{}
			for devID, dev := range d.Devices {
				if dev != nil && dev.UserID == id {
					gone[devID] = true
					delete(d.Devices, devID)
				}
			}
			kept := d.Commands[:0]
			for _, cmd := range d.Commands {
				if cmd != nil && cmd.UserID != id && !gone[cmd.DeviceID] {
					kept = append(kept, cmd)
				}
			}
			d.Commands = kept
			for devID, rev := range d.Revoked {
				if rev != nil && rev.UserID == id {
					delete(d.Revoked, devID)
				}
			}
			return nil
		})
	}
	deleteUserStorages(id)
	if downloadsStore != nil {
		_ = downloadsStore.update(func(d *downloadsData) error {
			for taskID, t := range d.Tasks {
				if t != nil && (t.Owner == id || (t.Upload != nil && t.Upload.UserID == id)) {
					delete(d.Tasks, taskID)
				}
			}
			return nil
		})
	}
	_ = removeFile(cfg.DataDir + "/avatars/" + id + ".jpg")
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
	deleteUserCascade(id)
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
		"transcodeEnabled": s.TranscodeEnabled, "transcodeMode": s.TranscodeMode, "transcodeDevice": s.TranscodeDevice,
		"transcodeStatus": transcodeStatusCurrent(),
		"hgFetchURL": effectiveHGFetchURL(s.HGFetchURL), "hgFetchStatus": probeHGFetchStatus(),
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
		TranscodeEnabled *bool           `json:"transcodeEnabled"`
		TranscodeMode    *string         `json:"transcodeMode"`
		TranscodeDevice  *string         `json:"transcodeDevice"`
		HGFetchURL       *string         `json:"hgFetchURL"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if body.TranscodeMode != nil && !validTranscodeMode(*body.TranscodeMode) {
		jsonErr(c, 400, "转码方式非法")
		return
	}
	if body.TranscodeDevice != nil && !validTranscodeDevice(*body.TranscodeDevice) {
		jsonErr(c, 400, "转码显卡参数非法")
		return
	}
	if body.HGFetchURL != nil {
		u := strings.TrimSpace(*body.HGFetchURL)
		if u != "" && !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
			jsonErr(c, 400, "取流服务地址需为 http:// 或 https://")
			return
		}
		body.HGFetchURL = &u
	}
	if body.BackendProxy != nil {
		p := strings.TrimSpace(*body.BackendProxy)
		if p != "" && !strings.HasPrefix(p, "http://") && !strings.HasPrefix(p, "https://") && !strings.HasPrefix(p, "socks5:") {
			jsonErr(c, 400, "代理地址需为 http/https/socks5")
			return
		}
	}
	if body.DownloadChannels != nil {
		valid := map[string]bool{}
		for _, ch := range downloadChannelNames {
			valid[ch] = true
		}
		// 旧渠道键（mobile/pad/tv/tvlegacy）容错忽略，不报错、不落盘
		for ch := range body.DownloadChannels {
			if !valid[ch] {
				delete(body.DownloadChannels, ch)
			}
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
		if body.TranscodeEnabled != nil {
			s.TranscodeEnabled = *body.TranscodeEnabled
		}
		if body.TranscodeMode != nil {
			s.TranscodeMode = *body.TranscodeMode
		}
		if body.TranscodeDevice != nil {
			s.TranscodeDevice = normalizeTranscodeDevice(*body.TranscodeDevice)
		}
		if body.HGFetchURL != nil {
			s.HGFetchURL = strings.TrimRight(*body.HGFetchURL, "/")
		}
		normalizeSettings(s)
		return nil
	})
	if body.TranscodeMode != nil || body.TranscodeDevice != nil {
		invalidateTranscodeCache()
	}
	cfg.BackendProxy = settingsStore.get().BackendProxy
	cfg.HGFetchURL = effectiveHGFetchURL(settingsStore.get().HGFetchURL)
	s := settingsStore.get()
	jsonOK(c, map[string]any{
		"ok": true, "registerOpen": s.RegisterOpen, "backendProxy": s.BackendProxy, "downloadChannels": s.DownloadChannels,
		"transcodeEnabled": s.TranscodeEnabled, "transcodeMode": s.TranscodeMode, "transcodeDevice": s.TranscodeDevice,
		"transcodeStatus": transcodeStatusCurrent(),
		"hgFetchURL": effectiveHGFetchURL(s.HGFetchURL), "hgFetchStatus": probeHGFetchStatus(),
	})
}

func effectiveHGFetchURL(saved string) string {
	if u := strings.TrimSpace(saved); u != "" {
		return strings.TrimRight(u, "/")
	}
	if u := strings.TrimSpace(os.Getenv("HG_FETCH_URL")); u != "" {
		return strings.TrimRight(u, "/")
	}
	return "http://127.0.0.1:18098"
}

var (
	fetchProbeMu   sync.Mutex
	fetchProbeAt   time.Time
	fetchProbeResp map[string]any
)

func probeHGFetchStatus() map[string]any {
	fetchProbeMu.Lock()
	defer fetchProbeMu.Unlock()
	if time.Since(fetchProbeAt) < 20*time.Second && fetchProbeResp != nil {
		return fetchProbeResp
	}
	fetchProbeResp = checkHGFetch(cfg.HGFetchURL, 3*time.Second)
	fetchProbeAt = time.Now()
	return fetchProbeResp
}

func checkHGFetch(rawURL string, timeout time.Duration) map[string]any {
	u := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	if u == "" {
		u = effectiveHGFetchURL("")
	}
	start := time.Now()
	fr, err := curlFetch(u+"/search?q=test&page=1", fetchOptions{Timeout: timeout, MaxBytes: 1 << 20})
	if err != nil {
		return map[string]any{"ok": false, "url": u, "error": err.Error()}
	}
	if fr == nil || fr.Status != http.StatusOK {
		code := 0
		if fr != nil {
			code = fr.Status
		}
		return map[string]any{"ok": false, "url": u, "code": code, "error": "取流服务未返回 200（端口可能被其他服务占用）"}
	}
	var root map[string]any
	if json.Unmarshal(fr.Body, &root) != nil || (root["items"] == nil && root["episodes"] == nil) {
		return map[string]any{"ok": false, "url": u, "code": fr.Status, "error": "该地址不是 hongguo-fetch 取流服务（注意与后端端口冲突）"}
	}
	return map[string]any{"ok": true, "url": u, "code": fr.Status, "ms": time.Since(start).Milliseconds()}
}

func handleFetchTest(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	_ = c.bodyJSON(&body)
	target := strings.TrimSpace(body.URL)
	if target == "" {
		target = effectiveHGFetchURL(settingsStore.get().HGFetchURL)
	}
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		jsonErr(c, 400, "取流服务地址需为 http:// 或 https://")
		return
	}
	jsonOK(c, checkHGFetch(target, 8*time.Second))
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
