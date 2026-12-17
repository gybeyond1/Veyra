package main

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Config 后端全局配置。环境变量在启动时读取一次，运行期由 settings.json 覆盖的字段单独放在 Settings。
type Config struct {
	Port          string
	DataDir       string
	DownloadDir   string
	AdminPass     string
	BackendVer    string
	HGSigner      string
	HGFetchURL    string
	HGCoolDownMS  int64
	HGFetchGapMS  int64
	RegisterOpen  bool
	ProxyStrict   bool
	WebhookSecret string
	BackendProxy  string // 启动时从 settings.json 读入
}

var cfg Config

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && v != "" {
		return v
	}
	return def
}

func envBool(key string, def bool) bool {
	v, ok := os.LookupEnv(key)
	if !ok {
		return def
	}
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "false" || v == "0" || v == "no" {
		return false
	}
	if v == "true" || v == "1" || v == "yes" {
		return true
	}
	return def
}

func envInt64(key string, def int64) int64 {
	v := env(key, "")
	var n int64
	if _, err := fmt.Sscan(v, &n); err != nil {
		return def
	}
	return n
}

// pickWritableDataDir 依次尝试 DATA_DIR / cwd/data / 系统临时目录，选第一个可写目录。
func pickWritableDataDir(prefer string) string {
	cands := []string{prefer}
	wd, _ := os.Getwd()
	cands = append(cands, filepath.Join(wd, "data"), filepath.Join(os.TempDir(), "veyra-data"))
	for _, d := range cands {
		if d == "" {
			continue
		}
		if err := os.MkdirAll(d, 0o755); err == nil {
			f := filepath.Join(d, ".write-test")
			if w, err := os.OpenFile(f, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644); err == nil {
				w.Close()
				os.Remove(f)
				return d
			}
		}
	}
	return prefer
}

var versionRE = regexp.MustCompile(`versionName\s+"([^"]+)"`)

// backendVersion 优先读注入的环境变量，否则从 app/build.gradle 的 versionName 读取。
func backendVersion() string {
	if v := os.Getenv("VEYRA_BACKEND_VERSION"); v != "" {
		return v
	}
	wd, _ := os.Getwd()
	// 兼容从 server/、server/go/ 或仓库根启动
	for _, rel := range []string{
		filepath.Join("..", "app", "build.gradle"),
		filepath.Join("..", "..", "app", "build.gradle"),
		filepath.Join("app", "build.gradle"),
	} {
		p := filepath.Join(wd, rel)
		f, err := os.Open(p)
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if m := versionRE.FindStringSubmatch(sc.Text()); m != nil {
				f.Close()
				return m[1]
			}
		}
		f.Close()
	}
	return ""
}

func loadConfig() {
	cfg = Config{
		Port:          env("PORT", "8080"),
		DataDir:       pickWritableDataDir(env("DATA_DIR", "/data")),
		DownloadDir:   env("DOWNLOAD_DIR", "/video"),
		AdminPass:     os.Getenv("ADMIN_PASSWORD"),
		BackendVer:    backendVersion(),
		HGSigner:      os.Getenv("HG_SIGNER"),
		HGFetchURL:    env("HG_FETCH_URL", "http://127.0.0.1:18098"),
		HGCoolDownMS:  envInt64("HG_COOLDOWN_MS", 300000),
		HGFetchGapMS:  envInt64("HG_FETCH_GAP_MS", 1500),
		RegisterOpen:  envBool("REGISTER_OPEN", true),
		ProxyStrict:   envBool("PROXY_STRICT", true),
		WebhookSecret: os.Getenv("GITHUB_WEBHOOK_SECRET"),
	}
}
