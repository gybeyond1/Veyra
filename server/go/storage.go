package main

import (
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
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

	newID := ""
	if err := storagesStore.update(func(d *storagesData) error {
		if d.Storages == nil {
			d.Storages = map[string]*storageRecord{}
		}
		if !isEdit {
			count := 0
			for _, s := range d.Storages {
				if s != nil && s.UserID == userID {
					count++
				}
			}
			if count >= 40 {
				return fmt.Errorf("最多保存 40 个存储")
			}
			rec.ID = "s_" + randHex(6)
			rec.UserID = userID
		}
		newID = rec.ID
		d.Storages[rec.ID] = rec
		return nil
	}); err != nil {
		return nil, err
	}
	aux.UpdatedAt = nowMs()
	aux.Address = makeStorageAddress(rec.Type, aux.Host, aux.Port, aux.Secure, aux.Share, aux.Path)
	_ = storageAuxStore.update(func(m *map[string]*storageAux) error {
		(*m)[newID] = aux
		return nil
	})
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
