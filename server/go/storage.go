package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 远程存储登记（WebDAV / FTP / SMB）。
// 口令只存服务端，任何列表接口都不回传明文，只给 hasPass；恢复接口单独给本账号明文。
//
// 数据模型的 storageRecord 字段有限（没有 host/port/path/localId 等），
// 这些扩展字段放在同目录下的 storage-aux.json（由本文件的 storageAuxStore 管理），
// 两条记录用同一个 id 关联，读写始终一起更新。

type storageAux struct {
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Secure     bool   `json:"secure"`
	Share      string `json:"share"`
	Path       string `json:"path"`
	LocalID    string `json:"localId"`
	DeviceID   string `json:"deviceId"`
	DeviceName string `json:"deviceName"`
	Address    string `json:"address"`
	UpdatedAt  int64  `json:"updatedAt"`
}

var (
	storageAuxStore *store[map[string]*storageAux]
	storageAuxOnce  sync.Once
	uploadMu        sync.Mutex

	storagePortRE = regexp.MustCompile(`^\d{1,5}$`)
	storageTypes  = map[string]string{"webdav": "WebDAV", "ftp": "FTP", "smb": "SMB"}
)

func ensureStorageAux() {
	storageAuxOnce.Do(func() {
		storageAuxStore = newStore[map[string]*storageAux]("storage-aux.json", map[string]*storageAux{})
	})
}

func registerStorageRoutes(r *router) {
	ensureStorageAux()
	r.GET("/api/storages", handleStorageList)
	r.POST("/api/storages", handleStorageSave)
	r.DELETE("/api/storages/:id", handleStorageDelete)
	r.GET("/api/storages/restore", handleStorageRestore)
	r.GET("/api/admin/storages", handleAdminStorageList)
}

// ---------- 工具 ----------

func stText(v any, max int) string {
	s := strings.Join(strings.Fields(toString(v)), " ")
	s = strings.TrimSpace(s)
	r := []rune(s)
	if max > 0 && len(r) > max {
		s = string(r[:max])
	}
	return s
}

func stBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		s := strings.ToLower(strings.TrimSpace(x))
		return s == "true" || s == "1" || s == "yes"
	case float64:
		return x != 0
	default:
		return false
	}
}

func cleanStorageHost(raw string) string {
	s := strings.TrimSpace(raw)
	if i := strings.Index(s, "://"); i >= 0 {
		s = s[i+3:]
	}
	if i := strings.Index(s, "@"); i >= 0 {
		s = s[i+1:]
	}
	s = strings.TrimRight(s, "/")
	if i := strings.IndexAny(s, "/?"); i >= 0 {
		s = s[:i]
	}
	// 去掉末尾的 :port（仅当只有一个冒号且后面是数字，兼容 IPv4/hostname）。
	if i := strings.LastIndex(s, ":"); i > 0 && i == strings.Index(s, ":") && storagePortRE.MatchString(s[i+1:]) {
		s = s[:i]
	}
	return s
}

func cleanStoragePath(v any) string {
	s := strings.ReplaceAll(toString(v), "\\", "/")
	segs := make([]string, 0)
	for _, seg := range strings.Split(s, "/") {
		seg = strings.TrimSpace(seg)
		if seg == "" || seg == "." {
			continue
		}
		segs = append(segs, seg)
	}
	if len(segs) == 0 {
		return ""
	}
	return "/" + strings.Join(segs, "/")
}

func storageDefaultPort(typ string, secure bool) int {
	if typ == "smb" {
		return 445
	}
	if typ == "ftp" {
		if secure {
			return 990
		}
		return 21
	}
	if secure {
		return 443
	}
	return 80
}

func makeStorageAddress(typ, host string, port int, secure bool, share, path string) string {
	if typ == "smb" {
		return "smb://" + host + "/" + share + path
	}
	scheme := "http"
	if typ == "ftp" {
		scheme = "ftp"
	}
	if secure {
		scheme += "s"
	}
	addr := scheme + "://" + host
	if port > 0 && port != storageDefaultPort(typ, secure) {
		addr += ":" + strconv.Itoa(port)
	}
	return addr + path
}

func storageTypeName(typ string) string {
	if n := storageTypes[typ]; n != "" {
		return n
	}
	return typ
}

func normalizeStorage(body map[string]any) (*storageRecord, *storageAux, error) {
	typ := strings.ToLower(strings.TrimSpace(asString(body["type"])))
	if storageTypes[typ] == "" {
		return nil, nil, fmt.Errorf("不支持的存储类型")
	}
	host := cleanStorageHost(asString(body["host"]))
	if host == "" {
		return nil, nil, fmt.Errorf("请填写服务器地址")
	}
	secure := stBool(body["secure"])
	port := toInt(body["port"])
	if port <= 0 || port >= 65536 {
		port = storageDefaultPort(typ, secure)
	}
	share := ""
	if typ == "smb" {
		share = strings.Trim(stText(body["share"], 80), "/")
		if share == "" {
			return nil, nil, fmt.Errorf("SMB 需要填写共享文件夹名")
		}
	}
	path := cleanStoragePath(body["path"])
	name := stText(body["name"], 40)
	if name == "" {
		name = host
	}
	user := stText(body["user"], 80)
	if user == "" {
		user = stText(body["username"], 80)
	}
	pass := asString(body["pass"])
	if pass == "" {
		pass = asString(body["password"])
	}
	if len([]rune(pass)) > 200 {
		pass = string([]rune(pass)[:200])
	}
	cleanup := true
	if v, ok := body["cleanup"]; ok {
		cleanup = stBool(v)
	}
	aux := &storageAux{
		Host: host, Port: port, Secure: secure, Share: share, Path: path,
		LocalID: stText(body["localId"], 40), DeviceID: stText(body["deviceId"], 80),
		DeviceName: stText(body["deviceName"], 40),
		Address:    makeStorageAddress(typ, host, port, secure, share, path),
		UpdatedAt:  nowMs(),
	}
	rec := &storageRecord{
		Name: name, Type: typ, Username: user, Password: pass,
		Cleanup: cleanup, CreatedAt: nowMs(),
	}
	return rec, aux, nil
}

func publicStorageView(rec *storageRecord, aux *storageAux) map[string]any {
	if aux == nil {
		aux = &storageAux{Port: storageDefaultPort(rec.Type, false)}
	}
	addr := aux.Address
	if addr == "" {
		addr = makeStorageAddress(rec.Type, aux.Host, aux.Port, aux.Secure, aux.Share, aux.Path)
	}
	return map[string]any{
		"id": rec.ID, "name": rec.Name, "type": rec.Type, "typeName": storageTypeName(rec.Type),
		"address": addr, "host": aux.Host, "port": aux.Port, "share": aux.Share, "path": aux.Path,
		"user": rec.Username, "secure": aux.Secure, "cleanup": rec.Cleanup,
		"hasPass": rec.Password != "", "localId": aux.LocalID, "deviceId": aux.DeviceID,
		"deviceName": aux.DeviceName, "direct": rec.Type == "webdav", "updatedAt": aux.UpdatedAt,
	}
}

func findStorage(id, userID string) (*storageRecord, *storageAux) {
	ensureStorageAux()
	var rec *storageRecord
	storagesStore.view(func(d *storagesData) {
		if r := d.Storages[id]; r != nil && (r.UserID == userID || userID == "") {
			cp := *r
			rec = &cp
		}
	})
	if rec == nil {
		return nil, nil
	}
	var aux *storageAux
	storageAuxStore.view(func(m *map[string]*storageAux) {
		if a := (*m)[id]; a != nil {
			cp := *a
			aux = &cp
		}
	})
	if aux == nil {
		aux = &storageAux{Host: rec.URL}
	}
	if aux.Address == "" {
		aux.Address = makeStorageAddress(rec.Type, aux.Host, aux.Port, aux.Secure, aux.Share, aux.Path)
	}
	return rec, aux
}

type storagePair struct {
	rec *storageRecord
	aux *storageAux
}

func collectStoragePairs(userID string) []storagePair {
	ensureStorageAux()
	pairs := make([]storagePair, 0)
	storagesStore.view(func(d *storagesData) {
		for _, r := range d.Storages {
			if r == nil || (userID != "" && r.UserID != userID) {
				continue
			}
			cp := *r
			pairs = append(pairs, storagePair{rec: &cp})
		}
	})
	storageAuxStore.view(func(m *map[string]*storageAux) {
		for i := range pairs {
			if a := (*m)[pairs[i].rec.ID]; a != nil {
				cp := *a
				pairs[i].aux = &cp
			}
		}
	})
	for i := range pairs {
		if pairs[i].aux == nil {
			pairs[i].aux = &storageAux{}
		}
		if pairs[i].aux.Address == "" {
			pairs[i].aux.Address = makeStorageAddress(pairs[i].rec.Type, pairs[i].aux.Host,
				pairs[i].aux.Port, pairs[i].aux.Secure, pairs[i].aux.Share, pairs[i].aux.Path)
		}
	}
	return pairs
}

func listStorages(userID string) []map[string]any {
	pairs := collectStoragePairs(userID)
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].rec.Type != pairs[j].rec.Type {
			return pairs[i].rec.Type < pairs[j].rec.Type
		}
		return pairs[i].aux.UpdatedAt > pairs[j].aux.UpdatedAt
	})
	out := make([]map[string]any, 0, len(pairs))
	for _, p := range pairs {
		out = append(out, publicStorageView(p.rec, p.aux))
	}
	return out
}

func restoreStorages(userID string) []map[string]any {
	pairs := collectStoragePairs(userID)
	sort.Slice(pairs, func(i, j int) bool { return pairs[i].aux.UpdatedAt < pairs[j].aux.UpdatedAt })
	out := make([]map[string]any, 0, len(pairs))
	for _, p := range pairs {
		v := publicStorageView(p.rec, p.aux)
		v["pass"] = p.rec.Password
		v["password"] = p.rec.Password
		out = append(out, v)
	}
	return out
}

func saveStorage(userID string, body map[string]any) (map[string]any, error) {
	ensureStorageAux()
	id := stText(body["id"], 120)

	var oldRec *storageRecord
	storagesStore.view(func(d *storagesData) {
		if r := d.Storages[id]; r != nil && r.UserID == userID {
			cp := *r
			oldRec = &cp
		}
	})
	var oldAux *storageAux
	storageAuxStore.view(func(m *map[string]*storageAux) {
		if a := (*m)[id]; a != nil {
			cp := *a
			oldAux = &cp
		}
	})

	rec, aux, err := normalizeStorage(body)
	if err != nil {
		return nil, err
	}
	isEdit := oldRec != nil
	if isEdit {
		// 编辑时密码留空 = 保持原密码。
		if rec.Password == "" {
			rec.Password = oldRec.Password
		}
		rec.ID = id
		rec.UserID = userID
		rec.CreatedAt = oldRec.CreatedAt
	}
	if oldAux != nil {
		if aux.LocalID == "" {
			aux.LocalID = oldAux.LocalID
		}
		if aux.DeviceID == "" {
			aux.DeviceID = oldAux.DeviceID
		}
		if aux.DeviceName == "" {
			aux.DeviceName = oldAux.DeviceName
		}
	}

	if !isEdit {
		count := 0
		storagesStore.view(func(d *storagesData) {
			for _, s := range d.Storages {
				if s != nil && s.UserID == userID {
					count++
				}
			}
		})
		if count >= 40 {
			return nil, fmt.Errorf("最多保存 40 个存储")
		}
		rec.ID = "s_" + randHex(6)
		rec.UserID = userID
	}
	aux.UpdatedAt = nowMs()
	aux.Address = makeStorageAddress(rec.Type, aux.Host, aux.Port, aux.Secure, aux.Share, aux.Path)
	rec.URL = aux.Address
	// aux 先落盘、storages 后落盘：storages.json 的双格式 Marshal 要读 aux 拼
	// Node 版 items，顺序反了 items 里就是上一版的 host/port（回滚即错位）。
	_ = storageAuxStore.update(func(m *map[string]*storageAux) error {
		(*m)[rec.ID] = aux
		return nil
	})
	if err := storagesStore.update(func(d *storagesData) error {
		if d.Storages == nil {
			d.Storages = map[string]*storageRecord{}
		}
		d.Storages[rec.ID] = rec
		return nil
	}); err != nil {
		return nil, err
	}
	return publicStorageView(rec, aux), nil
}

func removeStorage(id, userID string) bool {
	removed := false
	_ = storagesStore.update(func(d *storagesData) error {
		if r := d.Storages[id]; r != nil && r.UserID == userID {
			delete(d.Storages, id)
			removed = true
		}
		return nil
	})
	if removed {
		ensureStorageAux()
		_ = storageAuxStore.update(func(m *map[string]*storageAux) error {
			delete(*m, id)
			return nil
		})
	}
	return removed
}

// syncDeviceStorages 手机心跳带上来的远程存储配置：整组替换这台设备名下的条目，
// 设备上删掉的这里也跟着消失（原版 storages.js syncDevice）。
// 同一个 localId 在账号里只留一条：手机重装/换机后从后端恢复再上报时沿用原来的 id，
// 否则每重装一次就凭空多出一份重复配置。设备端不回传密码时沿用上次的。
func syncDeviceStorages(deviceID, userID, deviceName string, remotes []any) {
	ensureStorageAux()
	if remotes == nil {
		return
	}
	if len(remotes) > 20 {
		remotes = remotes[:20]
	}
	type entry struct {
		rec *storageRecord
		aux *storageAux
	}
	var entries []entry
	keep := map[string]bool{}
	// 先在锁外把上报条目规范化并定 id（要查存量 localId 映射）
	existingByLocal := map[string]string{} // localId -> id（仅设备上报过的条目）
	existingPass := map[string]string{}    // id -> 旧密码
	storagesStore.view(func(d *storagesData) {
		for id, r := range d.Storages {
			if r != nil && r.UserID == userID {
				existingPass[id] = r.Password
			}
		}
	})
	storageAuxStore.view(func(m *map[string]*storageAux) {
		for id, a := range *m {
			if a != nil && a.LocalID != "" && a.DeviceID != "" {
				if _, ok := existingPass[id]; ok {
					existingByLocal[a.LocalID] = id
				}
			}
		}
	})
	for _, raw := range remotes {
		body := asMap(raw)
		if body == nil {
			continue
		}
		rec, aux, err := normalizeStorage(body)
		if err != nil {
			log.Printf("[storages] 设备 %s 的存储配置无效: %v", deviceID, err)
			continue
		}
		localID := stText(body["id"], 40)
		if localID == "" {
			localID = randHex(4)
		}
		id := existingByLocal[localID]
		if id == "" {
			id = "d_" + deviceID + "_" + localID
			if len(id) > 120 {
				id = id[:120]
			}
		}
		if rec.Password == "" {
			rec.Password = existingPass[id]
		}
		rec.ID = id
		rec.UserID = userID
		rec.URL = aux.Address
		aux.LocalID = localID
		aux.DeviceID = deviceID
		aux.DeviceName = stText(deviceName, 40)
		aux.UpdatedAt = nowMs()
		keep[id] = true
		entries = append(entries, entry{rec: rec, aux: aux})
	}
	// aux 先行（同 saveStorage：双格式 Marshal 读 aux 拼 items）
	_ = storageAuxStore.update(func(m *map[string]*storageAux) error {
		for _, e := range entries {
			(*m)[e.rec.ID] = e.aux
		}
		return nil
	})
	var stale []string
	_ = storagesStore.update(func(d *storagesData) error {
		if d.Storages == nil {
			d.Storages = map[string]*storageRecord{}
		}
		for _, e := range entries {
			if old := d.Storages[e.rec.ID]; old != nil && old.CreatedAt != 0 {
				e.rec.CreatedAt = old.CreatedAt
			}
			d.Storages[e.rec.ID] = e.rec
		}
		return nil
	})
	// 这台设备名下、这次没上报的（设备上删了）清掉
	storageAuxStore.view(func(m *map[string]*storageAux) {
		for id, a := range *m {
			if a != nil && a.DeviceID == deviceID && !keep[id] {
				stale = append(stale, id)
			}
		}
	})
	if len(stale) > 0 {
		// 只删本账号的：设备换绑后旧账号同 deviceId 的条目不归这次同步管辖范围之外？
		// 原版按 deviceId+userId 双条件删，这里同样先过滤账号再删。
		var mine []string
		storagesStore.view(func(d *storagesData) {
			for _, id := range stale {
				if r := d.Storages[id]; r != nil && r.UserID == userID {
					mine = append(mine, id)
				}
			}
		})
		if len(mine) > 0 {
			_ = storagesStore.update(func(d *storagesData) error {
				for _, id := range mine {
					delete(d.Storages, id)
				}
				return nil
			})
			_ = storageAuxStore.update(func(m *map[string]*storageAux) error {
				for _, id := range mine {
					delete(*m, id)
				}
				return nil
			})
			// aux 删完再刷一次 storages，让双格式 items 与最终状态一致
			_ = storagesStore.flush()
		}
	}
}

// deleteUserStorages 删用户时连带清掉他的远程存储（含口令与 aux）。
func deleteUserStorages(userID string) {
	ensureStorageAux()
	var ids []string
	if storagesStore != nil {
		_ = storagesStore.update(func(d *storagesData) error {
			for id, r := range d.Storages {
				if r != nil && r.UserID == userID {
					ids = append(ids, id)
					delete(d.Storages, id)
				}
			}
			return nil
		})
	}
	if len(ids) > 0 {
		_ = storageAuxStore.update(func(m *map[string]*storageAux) error {
			for _, id := range ids {
				delete(*m, id)
			}
			return nil
		})
		if storagesStore != nil {
			_ = storagesStore.flush()
		}
	}
}

// remotePayload 把存储配置打包成设备端 RemoteStore 认识的字段（供设备中转用）。
func remotePayload(rec *storageRecord, aux *storageAux) map[string]any {
	return map[string]any{
		"id": aux.LocalID, "type": rec.Type, "name": rec.Name,
		"host": aux.Host, "port": aux.Port, "secure": aux.Secure, "insecure": true,
		"user": rec.Username, "pass": rec.Password, "share": aux.Share,
		"path": aux.Path, "cleanup": rec.Cleanup,
	}
}

// ---------- WebDAV 上传 ----------

func webdavRequest(method, target, user, pass, bodyPath, contentType string, timeout time.Duration) (int, error) {
	args := []string{
		"-sS", "-o", os.DevNull, "-w", "%{http_code}",
		"--max-time", fmt.Sprintf("%.0f", timeout.Seconds()), "-X", method,
	}
	if user != "" {
		args = append(args, "-u", user+":"+pass)
	}
	if contentType != "" {
		args = append(args, "-H", "Content-Type: "+contentType)
	}
	if bodyPath != "" {
		args = append(args, "--data-binary", "@"+bodyPath)
	}
	args = append(args, target)
	out, err := exec.Command("curl", args...).Output()
	if err != nil {
		return 0, err
	}
	code, _ := strconv.Atoi(strings.TrimSpace(string(out)))
	return code, nil
}

func uploadStorage(id, userID, filePath, fileName string) (map[string]any, error) {
	rec, aux := findStorage(id, userID)
	if rec == nil {
		return nil, fmt.Errorf("存储不存在")
	}
	if rec.Type != "webdav" {
		return nil, fmt.Errorf("%s 需要由添加它的设备中转，后端不能直连", storageTypeName(rec.Type))
	}
	base := strings.TrimRight(aux.Address, "/")
	// 逐级 MKCOL：少了中间目录 PUT 会 409；已存在返回 405，忽略。
	segs := make([]string, 0)
	for _, seg := range strings.Split(aux.Path, "/") {
		if seg != "" {
			segs = append(segs, seg)
		}
	}
	for i := range segs {
		partial := "/" + strings.Join(segs[:i+1], "/")
		target := makeStorageAddress(rec.Type, aux.Host, aux.Port, aux.Secure, "", partial)
		code, err := webdavRequest("MKCOL", target+"/", rec.Username, rec.Password, "", "", 15*time.Second)
		if err != nil {
			log.Printf("[upload] MKCOL %s: %v", target, err)
			continue
		}
		if code == 200 || code == 201 || code == 204 || code == 301 || code == 405 {
			continue
		}
		log.Printf("[upload] MKCOL %s -> %d", target, code)
	}
	st, err := os.Stat(filePath)
	if err != nil {
		return nil, err
	}
	target := base + "/" + url.PathEscape(fileName)
	code, err := webdavRequest("PUT", target, rec.Username, rec.Password, filePath, "video/mp4", 6*time.Hour)
	if err != nil {
		return nil, err
	}
	if code < 200 || code >= 300 {
		return nil, fmt.Errorf("WebDAV 上传失败（%d）", code)
	}
	return map[string]any{"url": target, "size": st.Size()}, nil
}

func startUploadMonitor() {
	go func() {
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for range tick.C {
			sweepUploads()
		}
	}()
}

func sweepUploads() {
	if !uploadMu.TryLock() {
		return
	}
	defer uploadMu.Unlock()

	type job struct {
		id, storageID, userID, output, fileName string
	}
	jobs := make([]job, 0)
	downloadsStore.view(func(d *downloadsData) {
		for _, t := range d.Tasks {
			if t == nil || t.Status != "done" || t.Upload == nil || t.Upload.Status != "pending" || t.Output == "" {
				continue
			}
			jobs = append(jobs, job{
				id: t.ID, storageID: t.Upload.StorageID, userID: t.Upload.UserID,
				output: t.Output, fileName: filepathBase(t.Output),
			})
		}
	})
	for _, j := range jobs {
		updateTask(j.id, func(t *downloadTask) {
			if t.Upload != nil && t.Upload.Status == "pending" {
				t.Upload.Status = "uploading"
				t.Upload.StartedAt = nowMs()
			}
		})
		result, err := uploadStorage(j.storageID, j.userID, j.output, j.fileName)
		if err != nil {
			updateTask(j.id, func(t *downloadTask) {
				if t.Upload != nil {
					t.Upload.Status = "failed"
					t.Upload.Error = err.Error()
					t.Upload.FinishedAt = nowMs()
				}
			})
			log.Printf("[upload] 失败: %v", err)
			continue
		}
		rec, _ := findStorage(j.storageID, j.userID)
		cleanup := rec != nil && rec.Cleanup
		updateTask(j.id, func(t *downloadTask) {
			if t.Upload != nil {
				t.Upload.Status = "done"
				t.Upload.URL = asString(result["url"])
				t.Upload.Error = ""
				t.Upload.FinishedAt = nowMs()
			}
			if cleanup {
				_ = os.Remove(t.Output)
				t.Output = ""
			}
		})
		log.Printf("[upload] 完成: %v", result["url"])
	}
}

func filepathBase(p string) string {
	// 不依赖 path/filepath：同时兼容 Windows 分隔符。
	if i := strings.LastIndexAny(p, `/\`); i >= 0 {
		return p[i+1:]
	}
	return p
}

// ---------- HTTP handlers ----------

func handleStorageList(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"storages": listStorages(c.User.ID)})
}

func handleStorageSave(c *Ctx) {
	if !auth(c) {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	saved, err := saveStorage(c.User.ID, body)
	if err != nil {
		jsonErr(c, 400, err.Error())
		return
	}
	jsonOK(c, map[string]any{"storage": saved})
}

func handleStorageDelete(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"ok": removeStorage(c.param("id"), c.User.ID)})
}

func handleStorageRestore(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"storages": restoreStorages(c.User.ID)})
}

func handleAdminStorageList(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	jsonOK(c, map[string]any{"storages": listStorages(c.query("userId"))})
}

// ---------- storages.json 双格式（回滚兼容） ----------
// Node 格式 {items:[{id,userId,name,type,host,port,secure,user,pass,share,path,
// cleanup,address,localId,deviceId,deviceName,updatedAt}]}；
// Go 内部拆成 storages 记录 + storage-aux.json 的扩展字段。
//
// 回滚兼容做法：storages.json 落盘时同时写两个键——
//
//	{"items":[...Node 格式...], "storages":{...Go 格式...}}
//
// Node 版只认 items、Go 版只认 storages，同一份数据目录两版来回切都不丢。
// 若回滚期间 Node 改过数据，items 与 storages 就会不一致；Go 下次启动时
// migrateLegacyStorages 检测到分歧就以 items 为准重建（Go 自己的双写是
// 单文件原子替换，不可能写出不一致的一对，分歧只可能来自 Node/手工编辑）。
type legacyStorageItem struct {
	ID         string `json:"id"`
	UserID     string `json:"userId"`
	Name       string `json:"name"`
	Type       string `json:"type"`
	Host       string `json:"host"`
	Port       int    `json:"port"`
	Secure     bool   `json:"secure"`
	User       string `json:"user"`
	Username   string `json:"username,omitempty"`
	Pass       string `json:"pass"`
	Password   string `json:"password,omitempty"`
	Share      string `json:"share"`
	Path       string `json:"path"`
	Cleanup    *bool  `json:"cleanup"`
	Address    string `json:"address"`
	LocalID    string `json:"localId"`
	DeviceID   string `json:"deviceId"`
	DeviceName string `json:"deviceName"`
	CreatedAt  int64  `json:"createdAt,omitempty"`
	UpdatedAt  int64  `json:"updatedAt"`
}

// auxSnapshotLocked 拼 items 用的 aux 快照。优先内存 store（与当前状态一致），
// 启动迁移期 store 还没建则读 storage-aux.json 文件。
// 锁序：调用方可能正持有 storages 锁，这里再取 aux 锁；全仓没有反向嵌套
// （save/sync 都是先 aux 后 storages 顺序落盘、collect 是顺序 view），不会死锁。
func auxSnapshot() map[string]*storageAux {
	out := map[string]*storageAux{}
	if storageAuxStore != nil {
		storageAuxStore.view(func(m *map[string]*storageAux) {
			for id, a := range *m {
				if a != nil {
					cp := *a
					out[id] = &cp
				}
			}
		})
		return out
	}
	if cfg.DataDir != "" {
		_ = readJSON(filepath.Join(cfg.DataDir, "storage-aux.json"), &out)
		if out == nil {
			out = map[string]*storageAux{}
		}
	}
	return out
}

func (d storagesData) legacyItems() []legacyStorageItem {
	aux := auxSnapshot()
	items := make([]legacyStorageItem, 0, len(d.Storages))
	for id, r := range d.Storages {
		if r == nil {
			continue
		}
		a := aux[id]
		if a == nil {
			a = &storageAux{}
		}
		addr := a.Address
		if addr == "" {
			addr = r.URL
		}
		if addr == "" {
			addr = makeStorageAddress(r.Type, a.Host, a.Port, a.Secure, a.Share, a.Path)
		}
		cleanup := r.Cleanup
		items = append(items, legacyStorageItem{
			ID: id, UserID: r.UserID, Name: r.Name, Type: r.Type,
			Host: a.Host, Port: a.Port, Secure: a.Secure,
			User: r.Username, Pass: r.Password, Share: a.Share, Path: a.Path,
			Cleanup: &cleanup, Address: addr, LocalID: a.LocalID,
			DeviceID: a.DeviceID, DeviceName: a.DeviceName,
			CreatedAt: r.CreatedAt, UpdatedAt: a.UpdatedAt,
		})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].UpdatedAt != items[j].UpdatedAt {
			return items[i].UpdatedAt < items[j].UpdatedAt
		}
		return items[i].ID < items[j].ID
	})
	return items
}

// MarshalJSON 双写 items + storages（见上方回滚兼容说明）。
func (d storagesData) MarshalJSON() ([]byte, error) {
	type rawStorages struct {
		Items    []legacyStorageItem       `json:"items"`
		Storages map[string]*storageRecord `json:"storages"`
	}
	storages := d.Storages
	if storages == nil {
		storages = map[string]*storageRecord{}
	}
	return json.Marshal(rawStorages{Items: d.legacyItems(), Storages: storages})
}

// UnmarshalJSON 认 storages 键；只有 items（纯 Node 文件）时由 items 构建记录，
// aux 部分由 migrateLegacyStorages 在建 store 前补齐。
func (d *storagesData) UnmarshalJSON(b []byte) error {
	var raw struct {
		Items    []legacyStorageItem       `json:"items"`
		Storages map[string]*storageRecord `json:"storages"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	if raw.Storages != nil {
		d.Storages = raw.Storages
		return nil
	}
	d.Storages = map[string]*storageRecord{}
	for _, it := range raw.Items {
		rec, _ := legacyItemToRecord(it)
		if rec != nil {
			d.Storages[rec.ID] = rec
		}
	}
	return nil
}

func legacyItemToRecord(it legacyStorageItem) (*storageRecord, *storageAux) {
	if it.ID == "" {
		return nil, nil
	}
	user := it.User
	if user == "" {
		user = it.Username
	}
	pass := it.Pass
	if pass == "" {
		pass = it.Password
	}
	cleanup := true
	if it.Cleanup != nil {
		cleanup = *it.Cleanup
	}
	addr := it.Address
	if addr == "" {
		addr = makeStorageAddress(it.Type, it.Host, it.Port, it.Secure, it.Share, it.Path)
	}
	created := it.CreatedAt
	if created == 0 {
		created = it.UpdatedAt
	}
	rec := &storageRecord{
		ID: it.ID, UserID: it.UserID, Name: it.Name, Type: it.Type, URL: addr,
		Username: user, Password: pass, Cleanup: cleanup, CreatedAt: created,
	}
	aux := &storageAux{
		Host: it.Host, Port: it.Port, Secure: it.Secure, Share: it.Share, Path: it.Path,
		LocalID: it.LocalID, DeviceID: it.DeviceID, DeviceName: it.DeviceName,
		Address: addr, UpdatedAt: it.UpdatedAt,
	}
	return rec, aux
}

// migrateLegacyStorages 启动时对账 storages.json：
//   - 只有 items（Node 存量/回滚后 Node 重写过）：以 items 为准重建 Go 记录 + aux，
//     原文件留 .node-backup；
//   - items 与 storages 都在但不一致（回滚期间 Node 改过）：同样以 items 为准；
//   - 两者一致或只有 storages（旧 Go 格式）：不动，之后每次落盘自动补成双格式。
func migrateLegacyStorages() {
	path := filepath.Join(cfg.DataDir, "storages.json")
	b, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var probe struct {
		Items    *[]legacyStorageItem      `json:"items"`
		Storages map[string]*storageRecord `json:"storages"`
	}
	if json.Unmarshal(b, &probe) != nil || probe.Items == nil {
		return // 已是 Go 格式或损坏（损坏由 store 留档处理）
	}
	auxPath := filepath.Join(cfg.DataDir, "storage-aux.json")
	existingAux := map[string]*storageAux{}
	_ = readJSON(auxPath, &existingAux)
	if existingAux == nil {
		existingAux = map[string]*storageAux{}
	}
	if probe.Storages != nil {
		// 双格式：比对 items 与 storages+aux 是否一致，一致就什么都不做。
		current := storagesData{Storages: probe.Storages}
		// legacyItems 读 auxSnapshot：迁移期 storageAuxStore 未建，走文件，与 existingAux 同源。
		want, _ := json.Marshal(current.legacyItems())
		gotItems := append([]legacyStorageItem(nil), (*probe.Items)...)
		sort.Slice(gotItems, func(i, j int) bool {
			if gotItems[i].UpdatedAt != gotItems[j].UpdatedAt {
				return gotItems[i].UpdatedAt < gotItems[j].UpdatedAt
			}
			return gotItems[i].ID < gotItems[j].ID
		})
		// Node 写 items 时没有 createdAt/username/password 字段，比对前抹掉差异字段。
		for i := range gotItems {
			gotItems[i].Username = ""
			gotItems[i].Password = ""
			gotItems[i].CreatedAt = 0
		}
		got, _ := json.Marshal(gotItems)
		// createdAt 只在 Go 侧有：把 want 里的也抹掉再比（omitempty，置 0 即消失）。
		var wantItems []legacyStorageItem
		_ = json.Unmarshal(want, &wantItems)
		for i := range wantItems {
			wantItems[i].CreatedAt = 0
		}
		want, _ = json.Marshal(wantItems)
		if string(want) == string(got) {
			return
		}
		log.Printf("[storages] storages.json 的 items 与 storages 不一致（回滚期间 Node 改过），以 items 为准重建")
	}
	data := storagesData{Storages: map[string]*storageRecord{}}
	aux := map[string]*storageAux{}
	for _, it := range *probe.Items {
		rec, a := legacyItemToRecord(it)
		if rec == nil {
			continue
		}
		// Go 侧独有的 createdAt 若还在就保留，别被 Node 的 updatedAt 冲掉。
		if old := probe.Storages[it.ID]; old != nil && old.CreatedAt != 0 {
			rec.CreatedAt = old.CreatedAt
		}
		data.Storages[it.ID] = rec
		aux[it.ID] = a
	}
	backup := path + ".node-backup"
	if _, err := os.Stat(backup); err != nil {
		_ = os.WriteFile(backup, b, 0o600)
	}
	if err := writeJSONAtomic(auxPath, aux); err != nil {
		log.Printf("[storages] 迁移写 storage-aux.json 失败: %v（保留 Node 原文件）", err)
		return
	}
	// 写双格式：MarshalJSON 读 aux 文件（store 未建）拼 items，与刚写的 aux 一致。
	if err := writeJSONAtomic(path, data); err != nil {
		log.Printf("[storages] 迁移写 storages.json 失败: %v", err)
		return
	}
	log.Printf("[storages] 已迁移 Node 存量远程存储 %d 条（原文件留档 %s）", len(data.Storages), backup)
}
