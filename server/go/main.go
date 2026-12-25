package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// 全局存储（启动后初始化）
var (
	usersStore     *store[map[string]*userRecord]
	sessionsStore  *store[map[string]*sessionRecord]
	settingsStore  *store[settingsData]
	otpStore       *store[otpData]
	devicesStore   *store[devicesData]
	downloadsStore *store[downloadsData]
	storagesStore  *store[storagesData]
	libraryStore   *store[map[string]any]
	reservStore    *store[map[string]any]
	adminSessions  map[string]int64 // token -> expiry ms
	adminMu        = &sync.Mutex{}
)

func main() {
	loadConfig()
	log.SetFlags(log.LstdFlags | log.Lshortfile)
	log.Printf("veyra-go dataDir=%s port=%s version=%s", cfg.DataDir, cfg.Port, cfg.BackendVer)
	ensureFFmpeg()

	initStores()
	cfg.BackendProxy = settingsStore.get().BackendProxy
	if u := strings.TrimSpace(settingsStore.get().HGFetchURL); u != "" {
		cfg.HGFetchURL = strings.TrimRight(u, "/")
	}
	initOTP()
	initAdminSessions()
	initAppUpdater()
	initDownloader()
	startStreamCacheSweeper()

	r := newRouter()
	registerRoutes(r)

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           r,
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		ch := make(chan os.Signal, 1)
		signal.Notify(ch, syscall.SIGTERM, syscall.SIGINT)
		<-ch
		log.Println("shutting down...")
		flushAll()
		_ = srv.Close()
	}()

	log.Printf("veyra-go listening on :%s", cfg.Port)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("listen: %v", err)
	}
}

func initStores() {
	usersStore = newStore[map[string]*userRecord]("users.json", map[string]*userRecord{})
	sessionsStore = newStore[map[string]*sessionRecord]("sessions.json", map[string]*sessionRecord{})
	pruneExpiredSessions()
	settingsStore = newStore[settingsData]("settings.json", settingsData{
		RegisterOpen: cfg.RegisterOpen, DownloadChannels: defaultDownloadChannels(),
		TranscodeEnabled: cfg.TranscodeHEVC && mergeH265, TranscodeMode: transcodeModeHardware,
		HGFetchURL: cfg.HGFetchURL,
	})
	_ = settingsStore.update(func(s *settingsData) error { normalizeSettings(s); return nil })
	otpStore = newStore[otpData]("otp.json", otpData{})
	devicesStore = newStore[devicesData]("devices.json", devicesData{
		Devices: map[string]*deviceRecord{}, Commands: []*commandRecord{}, Revoked: map[string]*revokeRecord{},
	})
	// 存量 devices.json 可能缺字段（老版本/手工编辑）：补齐 nil map/slice，免得心跳赋值 panic。
	_ = devicesStore.update(func(d *devicesData) error {
		if d.Devices == nil {
			d.Devices = map[string]*deviceRecord{}
		}
		if d.Commands == nil {
			d.Commands = []*commandRecord{}
		}
		if d.Revoked == nil {
			d.Revoked = map[string]*revokeRecord{}
		}
		return nil
	})
	downloadsStore = newStore[downloadsData]("downloads.json", downloadsData{Tasks: map[string]*downloadTask{}})
	migrateLegacyStorages()
	storagesStore = newStore[storagesData]("storages.json", storagesData{Storages: map[string]*storageRecord{}})
	libraryStore = newStore[map[string]any]("library.json", map[string]any{})
	reservStore = newStore[map[string]any]("reservations.json", map[string]any{})
	_ = os.MkdirAll(filepath.Join(cfg.DataDir, "avatars"), 0o755)
}

func flushAll() {
	if usersStore != nil {
		_ = usersStore.flush()
	}
	if sessionsStore != nil {
		_ = sessionsStore.flush()
	}
	if settingsStore != nil {
		_ = settingsStore.flush()
	}
	if otpStore != nil {
		_ = otpStore.flush()
	}
	if devicesStore != nil {
		_ = devicesStore.flush()
	}
	if downloadsStore != nil {
		_ = downloadsStore.flush()
	}
	if storageAuxStore != nil {
		_ = storageAuxStore.flush()
	}
	if storagesStore != nil {
		_ = storagesStore.flush()
	}
	if libraryStore != nil {
		_ = libraryStore.flush()
	}
	if reservStore != nil {
		_ = reservStore.flush()
	}
	saveAdminSessions()
}

func registerRoutes(r *router) {
	// 系统
	r.GET("/api/health", handleHealth)
	r.GET("/", handleIndex)
	r.GET("/admin", handleIndex)
	r.GET("/logo.png", handleStatic("logo.png", "image/png", "public, max-age=86400"))
	r.GET("/hls.min.js", handleStaticAsset("hls.min.js", "application/javascript; charset=utf-8", "public, max-age=86400"))
	r.GET("/intro.js", handleStatic("intro.js", "application/javascript; charset=utf-8", "public, max-age=86400"))
	r.GET("/intro.mp4", handleStatic("intro.mp4", "video/mp4", "public, max-age=86400"))
	// 登录页海报：先于 extras 注册（同路径先注册者胜），走带 ETag 的静态处理。
	r.GET("/login-poster-:n.jpg", handleLoginPosterStatic)
	// 预约上线检测：先于 extras 注册。extras 版把 notifiedAt 写在 get() 的深拷贝上
	// 再 flushLocked，落盘的还是旧数据（只提醒一次变成每次打开都提醒）；
	// 这里用 update 真落盘，并补 album 检测（UGC 合集在 video_detail 里是空壳）。
	r.POST("/api/reservations/check", handleReservationsCheckFixed)

	registerAccountRoutes(r)
	registerAdminRoutes(r)
	registerOTPRoutes(r)
	registerQRRoutes(r)
	registerDeviceRoutes(r)
	registerContentRoutes(r)
	registerHongguoRoutes(r)
	registerProxyRoutes(r)
	registerSourcesRoutes(r)
	registerDownloadRoutes(r)
	registerStorageRoutes(r)
	registerUpdateRoutes(r)
	registerExtrasRoutes(r)
}

func handleHealth(c *Ctx) {
	chain := map[string]string{}
	for _, n := range []string{"signer", "fetch"} {
		if b, err := os.ReadFile(filepath.Join("/tmp/veyra-state", n)); err == nil {
			chain[n] = strings.TrimSpace(string(b))
		} else {
			chain[n] = "unknown"
		}
	}
	chain["backend"] = "up"
	man := updManifestCopy()
	var upd any
	if man.Version != "" || len(man.Channels) > 0 {
		chs := make([]string, 0, len(man.Channels))
		for ch := range man.Channels {
			chs = append(chs, ch)
		}
		upd = map[string]any{"version": man.Version, "channels": chs}
	}
	var wake any
	if w := updWakeSnapshot(); w != nil {
		wake = map[string]any{"tag": w.Tag, "version": w.Version, "notes": w.Notes, "at": w.At}
	}
	_, ffErr := os.Stat(cfg.DownloadDir)
	jsonOK(c, map[string]any{
		"code": 200, "service": "veyra-backend", "status": "ok", "time": time.Now().UnixMilli(), "version": cfg.BackendVer,
		"registerOpen": settingsStore.get().RegisterOpen, "chain": chain,
		"download": map[string]any{"downloadDir": cfg.DownloadDir, "writable": ffErr == nil, "tasks": len(downloadsStore.get().Tasks)},
		"update":   upd, "updateProgress": updateProgressSnapshot(), "updateWake": wake,
	})
}

// ---------- 静态资源（预压缩 + ETag/304 + HEAD，对齐原版 sendStaticAsset） ----------

type staticAsset struct {
	body   []byte
	gz     []byte
	etag   string
	etagGz string
}

var (
	staticAssetMu    sync.Mutex
	staticAssetCache = map[string]*staticAsset{}
)

// loadStaticAsset 读一次并 gzip 预压缩（内容随镜像发布、运行期不变）；
// ETag 用内容哈希，镜像更新内容一变 ETag 自动变，浏览器重新协商拿新版。
// 读失败不缓存，下次请求重试（启动时目录还没就绪的场景）。
func loadStaticAsset(name string) *staticAsset {
	staticAssetMu.Lock()
	defer staticAssetMu.Unlock()
	if a := staticAssetCache[name]; a != nil {
		return a
	}
	body, err := os.ReadFile(filepath.Join(serverDir(), name))
	if err != nil {
		return nil
	}
	var buf bytes.Buffer
	gz, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	_, _ = gz.Write(body)
	_ = gz.Close()
	sum := sha256.Sum256(body)
	etag := `"` + hex.EncodeToString(sum[:])[:32] + `"`
	a := &staticAsset{body: body, gz: buf.Bytes(), etag: etag, etagGz: etag[:len(etag)-1] + `-gz"`}
	staticAssetCache[name] = a
	return a
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		fields := strings.Split(part, ";")
		token := strings.TrimSpace(fields[0])
		if token != "gzip" && token != "*" {
			continue
		}
		q := 1.0
		for _, p := range fields[1:] {
			p = strings.TrimSpace(p)
			if strings.HasPrefix(p, "q=") {
				if v, err := strconv.ParseFloat(p[2:], 64); err == nil {
					q = v
				}
			}
		}
		if q > 0 {
			return true
		}
	}
	return false
}

// ifNoneMatchHit If-None-Match 协商：支持弱 ETag 前缀与 *（原版同语义）。
func ifNoneMatchHit(r *http.Request, etag string) bool {
	for _, tag := range strings.Split(r.Header.Get("If-None-Match"), ",") {
		t := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(tag), "W/"))
		if t == etag || t == "*" {
			return true
		}
	}
	return false
}

func sendStaticAsset(c *Ctx, asset *staticAsset, contentType, cacheControl string) {
	useGz := acceptsGzip(c.R)
	etag := asset.etag
	if useGz {
		etag = asset.etagGz
	}
	h := c.W.Header()
	h.Set("Content-Type", contentType)
	h.Set("Cache-Control", cacheControl)
	h.Set("ETag", etag)
	h.Set("Vary", "Accept-Encoding")
	if ifNoneMatchHit(c.R, etag) {
		c.W.WriteHeader(http.StatusNotModified)
		return
	}
	body := asset.body
	if useGz {
		body = asset.gz
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	if c.R.Method == http.MethodHead {
		c.W.WriteHeader(http.StatusOK)
		return
	}
	_, _ = c.W.Write(body)
}

func handleIndex(c *Ctx) {
	asset := loadStaticAsset("webui.html")
	if asset == nil {
		http.Error(c.W, "webui not found", http.StatusNotFound)
		return
	}
	// no-cache = 每次协商 ETag：没变回 304，镜像更新后自动拿新页面，不吃旧缓存
	sendStaticAsset(c, asset, "text/html; charset=utf-8", "no-cache")
}

func handleStaticAsset(name, contentType, cacheControl string) handler {
	return func(c *Ctx) {
		asset := loadStaticAsset(name)
		if asset == nil {
			http.NotFound(c.W, c.R)
			return
		}
		sendStaticAsset(c, asset, contentType, cacheControl)
	}
}

// handleStatic 二进制/媒体静态文件：ETag 内容哈希 + ServeContent（Range/If-Modified-Since/HEAD）。
func handleStatic(name, contentType, cacheControl string) handler {
	return func(c *Ctx) {
		serveStaticFile(c, filepath.Join(serverDir(), name), name, contentType, cacheControl)
	}
}

func serveStaticFile(c *Ctx, path, name, contentType, cacheControl string) {
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(c.W, c.R)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.IsDir() {
		http.NotFound(c.W, c.R)
		return
	}
	h := c.W.Header()
	h.Set("Content-Type", contentType)
	h.Set("Cache-Control", cacheControl)
	// ETag 用大小+修改时间（媒体文件不整读算哈希）；ServeContent 会拿它做
	// If-None-Match 协商，命中回 304，HEAD 只回头不回 body。
	h.Set("ETag", `"`+strconv.FormatInt(st.Size(), 16)+"-"+strconv.FormatInt(st.ModTime().UnixNano(), 16)+`"`)
	http.ServeContent(c.W, c.R, name, st.ModTime(), f)
}

func handleLoginPosterStatic(c *Ctx) {
	n := c.Params["n"]
	if len(n) != 1 || n[0] < '0' || n[0] > '6' {
		http.NotFound(c.W, c.R)
		return
	}
	name := "login-poster-" + n + ".jpg"
	serveStaticFile(c, filepath.Join(serverDir(), name), name, "image/jpeg", "public, max-age=604800")
}

// ---------- 预约上线检测（notifiedAt 真落盘 + album 检测） ----------

// reservationAvailableNow 一部剧现在是否有可播放分集：seriesInfo→albumInfo，
// 和详情页同源（UGC 合集在 video_detail 里是空壳，只查分集表会永远判未上线）。
// 带 10 分钟缓存（与 extras 共用同一份缓存表）。
func reservationAvailableNow(source, id string) bool {
	key := reservationKey(source, id)
	resCheckMu.Lock()
	if hit, ok := reservationCheckCache[key]; ok && nowMs()-hit.At < reservationTTLMS {
		resCheckMu.Unlock()
		return hit.Available
	}
	resCheckMu.Unlock()

	available := false
	if eps, _, err := episodeVids(id); err == nil && len(eps) > 0 {
		available = true
	}
	if !available {
		if alb, err := albumInfo(id); err == nil && len(alb.Vids) > 0 {
			available = true
		}
	}
	resCheckMu.Lock()
	reservationCheckCache[key] = reservationCheck{At: nowMs(), Available: available}
	for len(reservationCheckCache) > 400 {
		for k := range reservationCheckCache {
			delete(reservationCheckCache, k)
			break
		}
	}
	resCheckMu.Unlock()
	return available
}

func handleReservationsCheckFixed(c *Ctx) {
	if !auth(c) {
		return
	}
	uid := c.User.ID
	type pendingItem struct {
		key, id, source, title, cover string
	}
	var pending []pendingItem
	reservStore.view(func(all *map[string]any) {
		for key, v := range asMap((*all)[uid]) {
			m := asMap(v)
			if m == nil || toInt64(m["notifiedAt"]) != 0 {
				continue
			}
			id := asString(m["id"])
			if id == "" {
				continue
			}
			pending = append(pending, pendingItem{
				key: key, id: id, source: asString(m["source"]),
				title: asString(m["title"]), cover: asString(m["cover"]),
			})
		}
	})
	available := []any{}
	var hitKeys []string
	// 串行跑，预约数量通常个位数；并发会把上游打挂（原版同理）
	for _, item := range pending {
		if reservationAvailableNow(item.source, item.id) {
			hitKeys = append(hitKeys, item.key)
			available = append(available, map[string]any{
				"id": item.id, "source": item.source, "title": item.title, "cover": item.cover,
			})
		}
	}
	if len(hitKeys) > 0 {
		// notifiedAt 必须写回 store 本体并落盘：写在深拷贝上等于没写，
		// 下次打开还会再提醒一次。update 同步落盘，强杀也不重复提醒。
		now := nowMs()
		_ = reservStore.update(func(all *map[string]any) error {
			bucket := asMap((*all)[uid])
			for _, key := range hitKeys {
				if m := asMap(bucket[key]); m != nil && toInt64(m["notifiedAt"]) == 0 {
					m["notifiedAt"] = now
				}
			}
			return nil
		})
	}
	jsonOK(c, map[string]any{"available": available})
}

// serverDir 返回静态文件所在目录（webui.html / logo.png 等），兼容从多处启动。
func serverDir() string {
	candidates := []string{
		".", "..", filepath.Join("..", "go"),
	}
	wd, _ := os.Getwd()
	for _, rel := range candidates {
		d := rel
		if !filepath.IsAbs(d) {
			d = filepath.Join(wd, rel)
		}
		if _, err := os.Stat(filepath.Join(d, "webui.html")); err == nil {
			return d
		}
	}
	return wd
}

var _ = json.Marshal
