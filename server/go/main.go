package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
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

	initStores()
	cfg.BackendProxy = settingsStore.get().BackendProxy
	initOTP()
	initAdminSessions()
	initAppUpdater()
	initDownloader()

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
	settingsStore = newStore[settingsData]("settings.json", settingsData{
		RegisterOpen: cfg.RegisterOpen, DownloadChannels: map[string]bool{},
	})
	otpStore = newStore[otpData]("otp.json", otpData{})
	devicesStore = newStore[devicesData]("devices.json", devicesData{
		Devices: map[string]*deviceRecord{}, Commands: []*commandRecord{}, Revoked: map[string]*revokeRecord{},
	})
	downloadsStore = newStore[downloadsData]("downloads.json", downloadsData{Tasks: map[string]*downloadTask{}})
	storagesStore = newStore[storagesData]("storages.json", storagesData{Storages: map[string]*storageRecord{}})
	libraryStore = newStore[map[string]any]("library.json", map[string]any{})
	reservStore = newStore[map[string]any]("reservations.json", map[string]any{})
	_ = os.MkdirAll(filepath.Join(cfg.DataDir, "avatars"), 0o755)
}

func flushAll() {
	if usersStore != nil {
		_ = usersStore.flushLocked()
	}
	if sessionsStore != nil {
		_ = sessionsStore.flushLocked()
	}
	if devicesStore != nil {
		_ = devicesStore.flushLocked()
	}
	if downloadsStore != nil {
		_ = downloadsStore.flushLocked()
	}
	if libraryStore != nil {
		_ = libraryStore.flushLocked()
	}
	if reservStore != nil {
		_ = reservStore.flushLocked()
	}
}

func registerRoutes(r *router) {
	// 系统
	r.GET("/api/health", handleHealth)
	r.GET("/", handleIndex)
	r.GET("/admin", handleIndex)
	r.GET("/logo.png", handleStatic("logo.png", "image/png"))
	r.GET("/hls.min.js", handleStatic("hls.min.js", "application/javascript"))
	r.GET("/intro.js", handleStatic("intro.js", "application/javascript"))
	r.GET("/intro.mp4", handleStatic("intro.mp4", "video/mp4"))

	registerAccountRoutes(r)
	registerAdminRoutes(r)
	registerOTPRoutes(r)
	registerQRRoutes(r)
	registerDeviceRoutes(r)
	registerContentRoutes(r)
	registerHongguoRoutes(r)
	registerProxyRoutes(r)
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
	jsonOK(c, map[string]any{
		"service": "veyra-backend-go", "status": "ok", "version": cfg.BackendVer,
		"registerOpen": settingsStore.get().RegisterOpen, "chain": chain,
		"updateProgress": updateProgressSnapshot(),
	})
}

func handleIndex(c *Ctx) {
	b, err := os.ReadFile(filepath.Join(serverDir(), "webui.html"))
	if err != nil {
		http.Error(c.W, "webui not found", http.StatusNotFound)
		return
	}
	c.W.Header().Set("Content-Type", "text/html; charset=utf-8")
	c.W.Header().Set("Cache-Control", "no-cache")
	// 简单的 gzip 协商
	if strings.Contains(c.R.Header.Get("Accept-Encoding"), "gzip") {
		c.W.Header().Set("Content-Encoding", "gzip")
		c.W.Header().Set("Vary", "Accept-Encoding")
		_ = writeGzip(c.W, b)
		return
	}
	_, _ = c.W.Write(b)
}

func handleStatic(name, contentType string) handler {
	return func(c *Ctx) {
		p := filepath.Join(serverDir(), name)
		f, err := os.Open(p)
		if err != nil {
			http.NotFound(c.W, c.R)
			return
		}
		defer f.Close()
		st, _ := f.Stat()
		c.W.Header().Set("Content-Type", contentType)
		c.W.Header().Set("Cache-Control", "public, max-age=86400")
		http.ServeContent(c.W, c.R, name, st.ModTime(), f)
	}
}

func writeGzip(w http.ResponseWriter, data []byte) error {
	gz := newGzipWriter(w)
	if _, err := gz.Write(data); err != nil {
		gz.Close()
		return err
	}
	return gz.Close()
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
