package main

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Config 后端全局配置。环境变量在启动时读取一次，运行期由 settings.json 覆盖的字段单独放在 Settings。
// 变量名与默认值逐项对齐原版 Node（index.js / downloader.js / hongguo-app.js / app-updater.js），
// 这样同一份 docker-compose 在 Node / Go 两版之间回滚时行为不变。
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

	// 下载（downloader.js）
	DownloadConcurrency int    // DOWNLOAD_CONCURRENCY，默认 10，钳 1..16
	KeepEpisodes        bool   // VEYRA_KEEP_EPISODES，默认 true，=0 关
	TranscodeHEVC       bool   // VEYRA_TRANSCODE_HEVC，默认 true，=0 关（逐集转 H.265）
	HuangguoCodec       string // VEYRA_HUANGGUO_CODEC，hevc（默认）| main
	LocalMergeDir       string // VEYRA_LOCAL_MERGE_DIR，默认「本地合并」
	LocalScanMS         int64  // VEYRA_LOCAL_SCAN_MS，默认 60000，=0 关定时重扫

	loaded bool // loadConfig 是否跑过（测试里直接拼 cfg 时下载侧回退读环境变量）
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

// envNotZero 对齐原版 `process.env.X !== '0'` 语义（VEYRA_KEEP_EPISODES /
// VEYRA_TRANSCODE_HEVC / VEYRA_MERGE_H265 / VEYRA_AUDIT_AUDIO / PROXY_STRICT）：
// 只有恰好等于 "0" 才关，写 "false" 也不关——回滚到 Node 时行为必须一致。
func envNotZero(key string) bool {
	return os.Getenv(key) != "0"
}

func envInt64(key string, def int64) int64 {
	v, ok := os.LookupEnv(key)
	if !ok || strings.TrimSpace(v) == "" {
		return def
	}
	n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
	if err != nil {
		// 原版 parseInt('abc') 是 NaN，再靠 `|| 默认` 兜底；这里同样回默认。
		// 但 "0" 是合法值（HG_FETCH_GAP_MS=0 关间隔、VEYRA_LOCAL_SCAN_MS=0 关重扫），不能被默认吞掉。
		if f, ferr := strconv.ParseFloat(strings.TrimSpace(v), 64); ferr == nil {
			return int64(f)
		}
		return def
	}
	return n
}

func clampInt64(n, lo, hi int64) int64 {
	if n < lo {
		return lo
	}
	if n > hi {
		return hi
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

// pickWritableDownloadDir 对齐 downloader.js ensureDirs：DOWNLOAD_DIR 不可写时
// 依次回退 DATA_DIR/video、cwd/video、系统临时目录，而不是等下载时才整批失败。
func pickWritableDownloadDir(prefer, dataDir string) string {
	wd, _ := os.Getwd()
	cands := []string{prefer, filepath.Join(dataDir, "video"), filepath.Join(wd, "video"), filepath.Join(os.TempDir(), "veyra-video")}
	for _, d := range cands {
		if d == "" {
			continue
		}
		if err := os.MkdirAll(d, 0o755); err != nil {
			continue
		}
		f := filepath.Join(d, ".write-test")
		if w, err := os.OpenFile(f, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644); err == nil {
			w.Close()
			os.Remove(f)
			if d != prefer {
				fmt.Fprintf(os.Stderr, "[download] 默认下载目录 %s 不可写，回退为 %s\n", prefer, d)
			}
			return d
		}
	}
	return prefer
}

var versionRE = regexp.MustCompile(`versionName\s+"([^"]+)"`)
var backendVersionRE = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

// backendVersion 优先读镜像构建时烘焙的版本 (VEYRA_BACKEND_VERSION_BAKED)，
// 其次才是 VEYRA_BACKEND_VERSION 环境变量，最后从 app/build.gradle 的 versionName 读取。
// compose 里钉死的旧 VEYRA_BACKEND_VERSION 不能盖掉新镜像的真实版本 (登录页脚卡在旧版)。
// 只认 x.y.z 语义版本，提交短 SHA 不显示到登录页脚。
func backendVersion() string {
	for _, key := range []string{"VEYRA_BACKEND_VERSION_BAKED", "VEYRA_BACKEND_VERSION"} {
		v := strings.TrimSpace(os.Getenv(key))
		if v == "" {
			continue
		}
		v = strings.TrimPrefix(v, "v")
		if backendVersionRE.MatchString(v) {
			return v
		}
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
	dataDir := pickWritableDataDir(env("DATA_DIR", "/data"))
	codec := "hevc"
	if strings.EqualFold(strings.TrimSpace(os.Getenv("VEYRA_HUANGGUO_CODEC")), "main") {
		codec = "main"
	}
	cfg = Config{
		Port:        env("PORT", "8080"),
		DataDir:     dataDir,
		DownloadDir: pickWritableDownloadDir(env("DOWNLOAD_DIR", "/video"), dataDir),
		AdminPass:   os.Getenv("ADMIN_PASSWORD"),
		BackendVer:  backendVersion(),
		HGSigner:    os.Getenv("HG_SIGNER"),
		HGFetchURL:  strings.TrimRight(env("HG_FETCH_URL", "http://127.0.0.1:18098"), "/"),
		// 原版 COOLDOWN_MS = max(60000, HG_COOLDOWN_MS || 300000)
		HGCoolDownMS:  clampInt64(envInt64("HG_COOLDOWN_MS", 300000), 60000, 24*3600*1000),
		HGFetchGapMS:  clampInt64(envInt64("HG_FETCH_GAP_MS", 1500), 0, 60000),
		RegisterOpen:  os.Getenv("REGISTER_OPEN") != "false" && os.Getenv("REGISTER_OPEN") != "0",
		ProxyStrict:   envNotZero("PROXY_STRICT"),
		WebhookSecret: os.Getenv("GITHUB_WEBHOOK_SECRET"),

		DownloadConcurrency: int(clampInt64(envInt64("DOWNLOAD_CONCURRENCY", 10), 1, 16)),
		KeepEpisodes:        envNotZero("VEYRA_KEEP_EPISODES"),
		TranscodeHEVC:       envNotZero("VEYRA_TRANSCODE_HEVC"),
		HuangguoCodec:       codec,
		LocalMergeDir:       env("VEYRA_LOCAL_MERGE_DIR", "本地合并"),
		LocalScanMS:         clampInt64(envInt64("VEYRA_LOCAL_SCAN_MS", 60000), 0, 24*3600*1000),
		loaded:              true,
	}
}
