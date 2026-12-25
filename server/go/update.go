package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net/http"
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

// 更新分发：对齐 Node 版 server/app-updater.js + index.js 相关路由 + release-hook.js。
//
// 拉取策略（每一步失败都换下一个源）：
//  1. 版本号：webhook 资产 → 按 tag 查 API（唤醒后 2 分钟内）→ releases.atom
//     → api.github.com/repos/<repo>/releases/latest
//  2. 包体：先探测大小与 Range 支持，支持就切 6 段并发、每段独立 .part、
//     每轮换源断点续传；不支持就单流多轮续传（-C -）。源 = 直连 + 公共反代镜像。
//  3. 4 个渠道全拉包（android/desktop/linux/ios；安卓只发通用包、Linux 332 起单 deb 双架构不分渠道）（管理员关掉的渠道不拉不分发）；必需渠道没齐 1 分钟重试，
//     webhook 快车道 5 秒一轮连打 24 轮。
//  4. 落盘前校验大小 + 文件头魔数 + sha256（API 给了 digest 就用它的），旧版按
//     APP_UPDATE_KEEP_VERSIONS 清理（默认只留最新 1 个）。
//  5. 登录页下载（/api/client-download）后端缓存优先，缺包时后端拉回
//     client-download/<channel>/ 缓存再发，拉不到才 302 GitHub。
//
// 与原版有意保留的差异（此前实测修复，不回退）：
//   - download-channels / 关渠道直链只读 5 分钟内存缓存、过期后台刷新，
//     GitHub 不可达时不堵下载弹窗（原版同步等 API 最长 20 秒）；
//     缓存未就绪时用清单 tag 拼资产直链（原版只回 releases/latest 页面）。
//   - /api/update/apk 缺包时走后端缓存下载再发（原版整包进内存转发，
//     且其 streamApk 引用未定义变量 file）；资产挑选带 pad/legacy 隔离
//     （原版只按 tv 记号挑，手机可能拿到 Pad 包）。
//   - 下载进度在 poll 结束时清掉（原版失败后 progress 残留，WebUI 会一直显示「下载中」）。

const (
	updUA          = "Veyra-Backend-Updater/1.0"
	updMaxBytes    = 384 * 1024 * 1024 // Linux 单 deb 含双架构载荷，体积约两倍单架构包
	updChunkCount  = 6
	updMaxRounds   = 8
	updWakeWindow  = 120 * 1000 // ms：唤醒后按 tag 精确查 API 的窗口
	updCacheTTL    = 5 * 60 * 1000
	updDefaultRepo = "gybeyond1/Veyra"
)

var (
	updChannels = []string{"android", "desktop", "linux", "ios"}
	updRequired = []string{"android"}
	// release 里没这个渠道的包就跳过（可后补渠道），免得每轮白重试；
	// android 是必需渠道不在此列（通用包没齐就重试）。
	updOptionalSkip = map[string]bool{
		"desktop": true, "linux": true, "ios": true,
	}
	updDefaultMirrors = []string{"", "https://gh-proxy.com/", "https://ghfast.top/", "https://github.moeyy.xyz/"}
)

// ---------- 环境变量（原版在模块加载时读，这里动态读，语义一致） ----------

func updRepo() string { return env("APP_UPDATE_REPO", updDefaultRepo) }
func updLatestAPI() string {
	return "https://api.github.com/repos/" + updRepo() + "/releases/latest"
}
func updTagAPI(tag string) string {
	return "https://api.github.com/repos/" + updRepo() + "/releases/tags/" + url.PathEscape(tag)
}
func updAtomURL() string { return "https://github.com/" + updRepo() + "/releases.atom" }
func updReleaseBase() string {
	return "https://github.com/" + updRepo() + "/releases/download/"
}
func updFallbackURL() string { return "https://github.com/" + updRepo() + "/releases/latest" }

// updMirrors 下载源前缀：空串 = 直连。APP_UPDATE_MIRRORS 逗号分隔覆盖，
// "direct" 占位表示直连（与原版 mirrors() 一致）。
func updMirrors() []string {
	raw, ok := os.LookupEnv("APP_UPDATE_MIRRORS")
	if !ok || raw == "" {
		return append([]string{}, updDefaultMirrors...)
	}
	out := []string{}
	for _, s := range strings.Split(raw, ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if s == "direct" {
			s = ""
		}
		out = append(out, s)
	}
	return out
}

func updKeepVersions() int {
	n := envInt64("APP_UPDATE_KEEP_VERSIONS", 1)
	if n < 1 {
		n = 1
	}
	return int(n)
}

// ---------- 数据结构 ----------

type updAsset struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	Digest             string `json:"digest"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type updRelease struct {
	TagName string     `json:"tag_name"`
	Body    string     `json:"body"`
	Assets  []updAsset `json:"assets"`
}

// updInfo discover() 的结果：版本号 + 说明 + 资产列表（atom 来源时 Assets 为空）。
type updInfo struct {
	Tag     string
	Version string
	Notes   string
	Assets  []updAsset
}

type updChannelEntry struct {
	File   string `json:"file"`
	Size   int64  `json:"size"`
	Sha256 string `json:"sha256"`
}

type updManifest struct {
	Version   string                     `json:"version"`
	Tag       string                     `json:"tag"`
	Notes     string                     `json:"notes"`
	FetchedAt int64                      `json:"fetchedAt"`
	Channels  map[string]updChannelEntry `json:"channels"`
}

type updProgress struct {
	Channel string
	Version string
	Mode    string // chunked / whole
	Round   int
	Total   int64
	Done    int64
}

type updWake struct {
	Tag     string
	Version string
	Notes   string
	Assets  []updAsset
	At      int64
}

type updLocalVersion struct {
	Version string
	File    string
	Size    int64
}

// 全局状态：updMu 保护 manifest / polling / progress / wake / focus / retryTimer。
var (
	updMu         sync.RWMutex
	updData       updManifest
	updPolling    bool
	updProg       *updProgress
	updWakeData   *updWake
	updWakeRound  int
	updFocus      string // "" = 无手动优先渠道（snapshot 里回 null）
	updStarted    bool
	updRetryTimer *time.Timer

	// GitHub latest 的 5 分钟内存缓存（index.js latestReleaseForClient）。
	updCacheMu  sync.Mutex
	updCacheAt  int64
	updCacheRel updRelease
)

var (
	updTagRE = regexp.MustCompile(`^v\d+\.\d+\.\d+$`)
	// 白名单：带版本号的各渠道包（347 起安卓/iOS 也带版本号：
	// Veyra-Android-TV-Pad-<版本>.apk / Veyra-iOS-iPad-<版本>.ipa）；
	// 历史固定名 Veyra-Android-TV-Pad.apk 仍放行（旧缓存/手动投递）；AppImage 不再放行。
	updFileRE      = regexp.MustCompile(`^(?:Veyra-Android-TV-Pad\.apk|Veyra(?:-Android-TV-Pad|-Desktop|-Linux|-iOS-iPad|-iOS)-\d+\.\d+\.\d+\.(?:apk|exe|deb|ipa))$`)
	updLocalNameRE = regexp.MustCompile(`^Veyra(?:-Android-TV-Pad|-Desktop|-Linux|-iOS-iPad|-iOS)-(\d+\.\d+\.\d+)\.(?:apk|exe|deb|ipa)$`)
	// 安卓资产：347 起带版本号 Veyra-Android-TV-Pad-<版本>.apk；
	// 历史固定名（331–346）一并认，资产再改名时渠道匹配不至于全灭。
	updAndroidRE   = regexp.MustCompile(`(?i)^Veyra-Android-TV-Pad(-\d+\.\d+\.\d+)?\.apk$`)
	updLegacyRE    = regexp.MustCompile(`(?i)tv[-_.]?legacy`)
	updPadRE       = regexp.MustCompile(`(?i)(^|[-_.])pad([-_.]|$)`)
	updTVRE        = regexp.MustCompile(`(?i)(^|[-_.])tv([-_.]|$)`)
	updBRRE        = regexp.MustCompile(`(?i)<br\s*/?>`)
	updBlockEndRE  = regexp.MustCompile(`(?i)</(p|li|h\d|div)>`)
	updHTMLTagRE   = regexp.MustCompile(`<[^>]+>`)
	updAtomTitleRE = regexp.MustCompile(`(?s)<title[^>]*>(.*?)</title>`)
	updAtomBodyRE  = regexp.MustCompile(`(?s)<content[^>]*>(.*?)</content>`)
	updAtomIDRE    = regexp.MustCompile(`(?s)<id>(.*?)</id>`)
	updAtomVerRE   = regexp.MustCompile(`v(\d+\.\d+\.\d+)`)
	updPkgNameRE   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:apk|exe|deb|ipa)$`)
	// 清理正则保留 AppImage：331 起不再拉它，旧缓存文件靠它被识别并删掉（不动 deb）。
	updPruneNameRE = regexp.MustCompile(`(?i)\.(apk|exe|AppImage|deb|ipa)$`)
	updPruneVerRE  = regexp.MustCompile(`(?i)(\d+\.\d+\.\d+)(?:-arm64)?\.(?:apk|exe|AppImage|deb|ipa)$`)
	updStatusRE    = regexp.MustCompile(`HTTP/[\d.]+\s+(\d{3})`)
	updRangeRE     = regexp.MustCompile(`(?i)content-range:\s*bytes\s+0-0/(\d+)`)
	updLengthRE    = regexp.MustCompile(`(?i)content-length:\s*(\d+)`)
)

// ---------- 路径 / 基础工具 ----------

func updRoot() string                { return filepath.Join(cfg.DataDir, "app-update") }
func updManifestPath() string        { return filepath.Join(updRoot(), "latest.json") }
func updChannelDir(ch string) string { return filepath.Join(updRoot(), ch) }
func updClientCacheDir(ch string) string {
	return filepath.Join(cfg.DataDir, "client-download", ch)
}

// updEnabled：管理员按渠道开关，缺省（键不存在）视为开启，与原版 channelEnabled 一致。
func updEnabled(ch string) bool {
	if settingsStore == nil {
		return true
	}
	m := settingsStore.get().DownloadChannels
	if v, ok := m[ch]; ok {
		return v
	}
	return true
}

func updProxy() string {
	if settingsStore != nil {
		if p := settingsStore.get().BackendProxy; p != "" {
			return p
		}
	}
	return cfg.BackendProxy
}

func updIsRequired(ch string) bool {
	for _, c := range updRequired {
		if c == ch {
			return true
		}
	}
	return false
}

func updKnownChannel(ch string) bool {
	for _, c := range updChannels {
		if c == ch {
			return true
		}
	}
	return false
}

func updVersionOf(tag string) string {
	s := strings.TrimSpace(tag)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	return s
}

// updCompare 比较 a、b 的版本号：a>b 返回 1，相等返回 0，否则 -1。
func updCompare(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		x, y := 0, 0
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			if x > y {
				return 1
			}
			return -1
		}
	}
	return 0
}

// updFileName 渠道 → GitHub Release 上的约定资产名（347 起四渠道全带版本号；
// 安卓 Veyra-Android-TV-Pad-<版本>.apk、iOS Veyra-iOS-iPad-<版本>.ipa）。
// Linux 只发一个 deb（332 起单包双架构 Architecture: all，包内
// x86_64+arm64 载荷、启动器按 uname -m 选）。
// 安卓名同时带 TV+Pad 记号是刻意的：分设备包更新
// 检测谁都不挑通用包（见客户端 channelMatches）。
// 注意：这只是拼名约定，真实资产名以 API 资产列表为准（见 updPickAsset 与
// updFetchChannelFile 的 API 回退），某次发版改了名不能把后端拉包卡死。
func updFileName(ch, v string) string {
	switch ch {
	case "desktop":
		return "Veyra-Desktop-" + v + ".exe"
	case "linux":
		return "Veyra-Linux-" + v + ".deb"
	case "ios":
		return "Veyra-iOS-iPad-" + v + ".ipa"
	default: // android
		return "Veyra-Android-TV-Pad-" + v + ".apk"
	}
}

// updLocalFileName 后端本地缓存文件名：347 起远端资产名全带版本号，
// 本地缓存与远端同名即可（同名即同版，不会旧包冒充新版）。
func updLocalFileName(ch, v string) string {
	return updFileName(ch, v)
}

func updIsLinux(ch string) bool { return ch == "linux" }

// updMatchesChannel 资产名是否属于某渠道（tv/legacy/pad/arm64 双向隔离，与原版同规则）。
func updMatchesChannel(ch, name string) bool {
	v := strings.ToLower(name)
	switch ch {
	case "desktop":
		return strings.HasSuffix(v, ".exe") && strings.Contains(v, "desktop")
	case "linux":
		// 单 deb 双架构：只认 Veyra-Linux-<版本>.deb，旧 -arm64.deb 分架构包不认
		return strings.HasSuffix(v, ".deb") && strings.Contains(v, "linux") &&
			!strings.HasSuffix(v, "-arm64.deb")
	case "ios":
		return strings.HasSuffix(v, ".ipa") && strings.Contains(v, "ios")
	}
	if !strings.HasSuffix(v, ".apk") {
		return false
	}
	return updAPKMatches(ch, name)
}

// updClientMatches client-download 用的匹配（Linux 只认 deb，format 参数仅兼容旧链接）。
func updClientMatches(ch, name, format string) bool {
	v := strings.ToLower(name)
	switch ch {
	case "desktop":
		return strings.HasSuffix(v, ".exe") && strings.Contains(v, "desktop")
	case "linux":
		// 332 起 Linux 单 deb 双架构：只认无架构后缀的 deb；
		// format=appimage/deb 旧链接都落到这一个包。
		_ = format
		return strings.Contains(v, "linux") && strings.HasSuffix(v, ".deb") &&
			!strings.HasSuffix(v, "-arm64.deb")
	case "ios":
		return strings.HasSuffix(v, ".ipa") && strings.Contains(v, "ios")
	}
	if !strings.HasSuffix(v, ".apk") {
		return false
	}
	return updAPKMatches(ch, name)
}

func updAPKMatches(ch, name string) bool {
	// APK 只有 android 通用包一个渠道：认 Veyra-Android-TV-Pad-<版本>.apk
	//（347 起带版本号；331–346 的历史固定名一并认）；旧分设备包名谁都不认。
	if ch != "android" {
		return false
	}
	return updAndroidRE.MatchString(name)
}

// updHasApks 必需包（android 通用包）是不是传上去了（桌面等可后补渠道缺包不算残缺）。
// 按渠道匹配（updMatchesChannel）判，不按约定文件名精确匹配：资产改名
// （如 347 安卓固定名改带版本号）时精确名永远对不上，webhook 一手资产
// 会被误判「还没齐」，后端拉包就此卡死。资产列表本就属于该 release，
// 渠道对了即算到齐，具体拉哪个名由 updPickAsset 挑真实资产名。
func updHasApks(assets []updAsset, version string) bool {
	if len(assets) == 0 || version == "" {
		return false
	}
	for _, ch := range updRequired {
		if !updHasAsset(assets, ch) {
			return false
		}
	}
	return true
}

// updHasAsset release 里有没有这个渠道的包。
func updHasAsset(assets []updAsset, ch string) bool {
	for _, a := range assets {
		if updMatchesChannel(ch, a.Name) {
			return true
		}
	}
	return false
}

// updPickAsset 优先按约定文件名精确命中，其次按渠道规则匹配。
func updPickAsset(ch, version string, assets []updAsset) *updAsset {
	want := updFileName(ch, version)
	for i := range assets {
		if assets[i].Name == want {
			return &assets[i]
		}
	}
	for i := range assets {
		if updMatchesChannel(ch, assets[i].Name) {
			return &assets[i]
		}
	}
	return nil
}

// updNotes release 说明转纯文本，只留开头几行（整坨 commit 列表没人看）。
func updNotes(body string) string {
	s := html.UnescapeString(body)
	s = updBRRE.ReplaceAllString(s, "\n")
	s = updBlockEndRE.ReplaceAllString(s, "\n")
	s = updHTMLTagRE.ReplaceAllString(s, "")
	lines := []string{}
	for _, ln := range strings.Split(s, "\n") {
		ln = strings.TrimSpace(ln)
		if ln != "" {
			lines = append(lines, ln)
		}
	}
	if len(lines) > 4 {
		lines = lines[:4]
	}
	out := strings.Join(lines, "\n")
	if r := []rune(out); len(r) > 240 {
		out = string(r[:240]) + "…"
	}
	return out
}

func updFileSHA256(p string) string {
	f, err := os.Open(p)
	if err != nil {
		return ""
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func updDigest(d string) string {
	d = strings.TrimSpace(d)
	if len(d) >= 7 && strings.EqualFold(d[:7], "sha256:") {
		return strings.ToLower(d[7:])
	}
	return ""
}

// updLocalVersions 本地已有的包（按文件名里的版本号降序），含手动投递的包。
func updLocalVersions(ch string) []updLocalVersion {
	out := []updLocalVersion{}
	entries, err := os.ReadDir(updChannelDir(ch))
	if err != nil {
		return out
	}
	for _, e := range entries {
		name := e.Name()
		m := updLocalNameRE.FindStringSubmatch(name)
		if m == nil || name != updLocalFileName(ch, m[1]) {
			continue
		}
		st, err := e.Info()
		if err != nil || st.Size() <= 0 {
			continue
		}
		out = append(out, updLocalVersion{Version: m[1], File: name, Size: st.Size()})
	}
	sort.Slice(out, func(i, j int) bool { return updCompare(out[i].Version, out[j].Version) > 0 })
	return out
}

func updFirstLocal(ch string) *updLocalVersion {
	list := updLocalVersions(ch)
	if len(list) == 0 {
		return nil
	}
	return &list[0]
}

// updFileOf 下载路由用：白名单 + 路径校验 + 渠道开关，只返回确实存在的本地包。
func updFileOf(ch, name string) string {
	if !updKnownChannel(ch) || !updEnabled(ch) || name == "" || filepath.Base(name) != name {
		return ""
	}
	if !updFileRE.MatchString(name) {
		return ""
	}
	p := filepath.Join(updChannelDir(ch), name)
	if !strings.HasPrefix(p, updChannelDir(ch)+string(filepath.Separator)) {
		return ""
	}
	if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
		return p
	}
	return ""
}

func updManifestCopy() updManifest {
	updMu.RLock()
	defer updMu.RUnlock()
	m := updData
	if m.Channels != nil {
		cp := make(map[string]updChannelEntry, len(m.Channels))
		for k, v := range m.Channels {
			cp[k] = v
		}
		m.Channels = cp
	}
	return m
}

func updPublishManifest(m updManifest) {
	updMu.Lock()
	updData = m
	updMu.Unlock()
}

// ---------- curl 基础 ----------

// updCurl 跑一次 curl，stdout 截断到 capBytes（原版 maxBuffer 8MB）。
func updCurl(args []string, timeout time.Duration, capBytes int) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "curl", args...)
	var buf bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &buf, n: capBytes}
	cmd.Stderr = io.Discard
	err := cmd.Run()
	return buf.Bytes(), err
}

type limitedWriter struct {
	w io.Writer
	n int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.n > 0 {
		keep := p
		if len(keep) > l.n {
			keep = keep[:l.n]
		}
		_, _ = l.w.Write(keep)
		l.n -= len(keep)
	}
	return len(p), nil
}

func updCurlProxyArgs(args []string) []string {
	if proxy := updProxy(); proxy != "" {
		args = append(args, "-x", proxy)
	}
	return args
}

// updFetchText 抓一小段文本（atom / api json），源失败自动换下一个镜像。
func updFetchText(rawURL string, timeout time.Duration) (string, error) {
	lastErr := fmt.Errorf("no source")
	for _, prefix := range updMirrors() {
		args := []string{"-sS", "-L", "--fail",
			"--max-time", strconv.Itoa(int(timeout.Seconds())),
			"-A", updUA, "-H", "Accept: application/atom+xml, application/json"}
		args = updCurlProxyArgs(args)
		args = append(args, prefix+rawURL)
		out, err := updCurl(args, timeout+10*time.Second, 8<<20)
		if err == nil && len(out) > 0 {
			return string(out), nil
		}
		if err != nil {
			lastErr = err
		} else {
			lastErr = fmt.Errorf("empty body")
		}
	}
	return "", lastErr
}

// updParseAtom 从 releases.atom 拿最新版本：entry title 是「Veyra v0.27.8」不是纯 tag，
// 从 title / id 里抽 vX.Y.Z（原版踩过直接匹配 title 的坑，匿名 API 限流后清单不动）。
func updParseAtom(xml string) *updInfo {
	entries := strings.Split(xml, "<entry>")
	if len(entries) < 2 {
		return nil
	}
	first := entries[1]
	title, content, id := "", "", ""
	if m := updAtomTitleRE.FindStringSubmatch(first); m != nil {
		title = m[1]
	}
	if m := updAtomBodyRE.FindStringSubmatch(first); m != nil {
		content = m[1]
	}
	if m := updAtomIDRE.FindStringSubmatch(first); m != nil {
		id = m[1]
	}
	hit := updAtomVerRE.FindStringSubmatch(title + " " + id)
	if hit == nil {
		return nil
	}
	return &updInfo{Tag: "v" + hit[1], Version: hit[1], Notes: updNotes(content)}
}

func updParseReleaseJSON(raw string) (updInfo, error) {
	var rel updRelease
	if err := json.Unmarshal([]byte(raw), &rel); err != nil {
		return updInfo{}, err
	}
	tag := strings.TrimSpace(rel.TagName)
	if !updTagRE.MatchString(tag) {
		return updInfo{}, fmt.Errorf("release tag 格式异常: %s", tag)
	}
	assets := rel.Assets
	if assets == nil {
		assets = []updAsset{}
	}
	return updInfo{Tag: tag, Version: updVersionOf(tag), Notes: updNotes(rel.Body), Assets: assets}, nil
}

// updReleaseByTag 按 tag 精确查一次 release（webhook 带了 tag，没必要求助 atom 缓存）。
func updReleaseByTag(tag string) (updInfo, error) {
	raw, err := updFetchText(updTagAPI(tag), 15*time.Second)
	if err != nil {
		return updInfo{}, err
	}
	return updParseReleaseJSON(raw)
}

// updDiscover 查最新版本：webhook 资产 → 按 tag API → atom → API latest。
func updDiscover(hint *updWake) (updInfo, error) {
	// webhook 带来的一手资产列表：必需包（通用包）在就直接用，一个外部请求都不发。
	if hint != nil && updHasApks(hint.Assets, hint.Version) {
		return updInfo{Tag: hint.Tag, Version: hint.Version, Notes: hint.Notes, Assets: hint.Assets}, nil
	}
	// 刚被唤醒的两分钟内按 tag 精确查：atom 走 CDN，新版本常常要几十秒才出现。
	if hint != nil && nowMs()-hint.At < updWakeWindow {
		if info, err := updReleaseByTag(hint.Tag); err == nil {
			return info, nil
		} else {
			log.Printf("[update] 按 tag 查 %s 失败：%v", hint.Tag, err)
		}
	}
	// 首选 atom：体积小、不吃 API 限流、反代也更容易代理。
	if xml, err := updFetchText(updAtomURL(), 20*time.Second); err == nil {
		if info := updParseAtom(xml); info != nil {
			return *info, nil
		}
	} else {
		log.Printf("[update] atom 拉取失败：%v", err)
	}
	// 兜底走 API。
	raw, err := updFetchText(updLatestAPI(), 20*time.Second)
	if err != nil {
		return updInfo{}, err
	}
	return updParseReleaseJSON(raw)
}

// ---------- GitHub latest 客户端缓存（index.js latestReleaseForClient） ----------

func updFetchLatest() (updRelease, error) {
	fr, err := curlFetch(updLatestAPI(), fetchOptions{
		Timeout:  20 * time.Second,
		MaxBytes: 4 << 20,
		Proxy:    updProxy(),
		Headers: map[string]string{
			"User-Agent": "Veyra-Backend",
			"Accept":     "application/vnd.github+json",
		},
	})
	if err != nil {
		return updRelease{}, err
	}
	if fr.Status < 200 || fr.Status >= 300 {
		return updRelease{}, fmt.Errorf("GitHub HTTP %d", fr.Status)
	}
	var rel updRelease
	if err := json.Unmarshal(fr.Body, &rel); err != nil {
		return updRelease{}, fmt.Errorf("GitHub 响应解析失败: %w", err)
	}
	if !updTagRE.MatchString(rel.TagName) {
		return updRelease{}, fmt.Errorf("release tag 格式异常: %s", rel.TagName)
	}
	return rel, nil
}

func updCacheStore(rel updRelease) {
	updCacheMu.Lock()
	updCacheRel, updCacheAt = rel, nowMs()
	updCacheMu.Unlock()
}

// updLatestCached 5 分钟内存缓存；过期同步刷新，刷新失败回退旧缓存（有的话）。
func updLatestCached() (updRelease, error) {
	updCacheMu.Lock()
	rel, at := updCacheRel, updCacheAt
	updCacheMu.Unlock()
	if rel.TagName != "" && nowMs()-at < updCacheTTL {
		return rel, nil
	}
	fresh, err := updFetchLatest()
	if err != nil {
		if rel.TagName != "" {
			return rel, nil
		}
		return updRelease{}, err
	}
	updCacheStore(fresh)
	return fresh, nil
}

func updGithubURL(ch, format string, rel updRelease, tag string) string {
	for i := range rel.Assets {
		a := &rel.Assets[i]
		if a.BrowserDownloadURL != "" && updClientMatches(ch, a.Name, format) {
			return a.BrowserDownloadURL
		}
	}
	if updTagRE.MatchString(tag) {
		// 缓存里没有资产列表时按约定资产名拼直链（format 仅兼容旧链接，不分道）
		_ = format
		return updReleaseBase() + tag + "/" + url.PathEscape(updFileName(ch, updVersionOf(tag)))
	}
	return updFallbackURL()
}

// updLatestCachedFast 请求路径专用：只读缓存，过期就后台刷新，绝不让
// GitHub 不可达（超时 20s）堵住下载弹窗/直链跳转。
var updRefreshMu sync.Mutex
var updRefreshing bool

func updLatestCachedFast() (updRelease, error) {
	updCacheMu.Lock()
	rel, at := updCacheRel, updCacheAt
	updCacheMu.Unlock()
	if rel.TagName == "" || nowMs()-at >= updCacheTTL {
		updRefreshMu.Lock()
		if !updRefreshing {
			updRefreshing = true
			go func() {
				_, _ = updLatestCached()
				updRefreshMu.Lock()
				updRefreshing = false
				updRefreshMu.Unlock()
			}()
		}
		updRefreshMu.Unlock()
	}
	if rel.TagName == "" {
		return updRelease{}, fmt.Errorf("latest 缓存未就绪")
	}
	return rel, nil
}

func updGithubForRequest(ch, format string) string {
	rel, err := updLatestCachedFast()
	tag := ""
	if err == nil {
		tag = rel.TagName
	}
	if tag == "" {
		tag = updManifestCopy().Tag
	}
	return updGithubURL(ch, format, rel, tag)
}

// ---------- 包体下载：探测 / 分段续传 / 单流续传 ----------

type updProbe struct {
	Size   int64
	Range  bool
	Prefix string
}

type updQuick struct {
	Limit  int
	Offset int
}

// updProbeRemote 探测远端大小与 Range 支持：-r 0-0 只要 1 字节，
// 拿到 206 + Content-Range 才算支持分段，只回 200 + Content-Length 的源只能整包下。
// quick（webhook 快车道）只探 2 个源、每轮换起点，别让超时把 5 秒节奏拖没。
func updProbeRemote(rawURL string, quick *updQuick) *updProbe {
	all := updMirrors()
	limit := len(all)
	offset := 0
	if quick != nil && quick.Limit > 0 && quick.Limit < limit {
		limit = quick.Limit
		offset = quick.Offset
	}
	maxTime := "40"
	if limit < len(all) {
		maxTime = "12"
	}
	for i := 0; i < limit; i++ {
		prefix := all[(offset+i)%len(all)]
		args := []string{"-sS", "-L", "--connect-timeout", "8", "--max-time", maxTime,
			"-r", "0-0", "-D", "-", "-o", os.DevNull, "-A", updUA}
		args = updCurlProxyArgs(args)
		args = append(args, prefix+rawURL)
		out, err := updCurl(args, 45*time.Second, 256<<10)
		if err != nil {
			continue
		}
		header := string(out)
		// 先看最终状态码：资产还没传上来时 GitHub 给 404，错误页的
		// Content-Length 照样能被解析成「包大小」，拼出来是假包。
		status := 0
		for _, m := range updStatusRE.FindAllStringSubmatch(header, -1) {
			status, _ = strconv.Atoi(m[1])
		}
		if status != 200 && status != 206 {
			continue
		}
		// 可能多次跳转、头有好几段，取最后出现的那个。
		if ms := updRangeRE.FindAllStringSubmatch(header, -1); len(ms) > 0 {
			size, _ := strconv.ParseInt(ms[len(ms)-1][1], 10, 64)
			return &updProbe{Size: size, Range: true, Prefix: prefix}
		}
		if ms := updLengthRE.FindAllStringSubmatch(header, -1); len(ms) > 0 {
			size, _ := strconv.ParseInt(ms[len(ms)-1][1], 10, 64)
			return &updProbe{Size: size, Range: false, Prefix: prefix}
		}
	}
	return nil
}

// updFetchRange 下载 [start,end] 段，outFile 已有字节视为有效、从断点续。
// 每段自己一个文件：共用 .part 时不支持 Range 的源会和已下数据互相踩。
func updFetchRange(rawURL, prefix string, start, end int64, outFile string) bool {
	need := end - start + 1
	var have int64
	if st, err := os.Stat(outFile); err == nil {
		have = st.Size()
	}
	if have >= need {
		return true
	}
	if have > need {
		_ = os.Remove(outFile)
		have = 0
	}
	tmp := outFile + ".tmp"
	_ = os.Remove(tmp)
	args := []string{"-sS", "-L", "--fail", "--connect-timeout", "15",
		// 分片后单连接速率本来就低，阈值压到 20KB/s，30 秒都不动才掐
		"--speed-limit", "20480", "--speed-time", "30", "--max-time", "600",
		"-r", fmt.Sprintf("%d-%d", start+have, end), "-o", tmp, "-A", updUA}
	args = updCurlProxyArgs(args)
	args = append(args, prefix+rawURL)
	_, _ = updCurl(args, 660*time.Second, 64<<10)

	if st, err := os.Stat(tmp); err == nil && st.Size() > 0 {
		got := st.Size()
		// 源忽略 Range 会回整包，长度远大于本段——拼进去就是废包，丢弃。
		if have+got <= need {
			if data, err := os.ReadFile(tmp); err == nil {
				if f, err := os.OpenFile(outFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
					_, _ = f.Write(data)
					_ = f.Close()
					have += got
				}
			}
		}
	}
	_ = os.Remove(tmp)
	return have >= need
}

// updDownloadWhole 单流下载（源不支持 Range 时用），-C - 多轮换源续传。
func updDownloadWhole(rawURL, partFile string, round int) (bool, string) {
	sources := updMirrors()
	prefix := ""
	if len(sources) > 0 {
		prefix = sources[round%len(sources)]
	}
	args := []string{"-sS", "-L", "--fail", "--connect-timeout", "15",
		"--speed-limit", "30720", "--speed-time", "30", "--max-time", "600",
		"-A", updUA, "-o", partFile, "-C", "-"}
	args = updCurlProxyArgs(args)
	args = append(args, prefix+rawURL)
	_, err := updCurl(args, 660*time.Second, 64<<10)
	source := prefix
	if source == "" {
		source = "直连"
	}
	return err == nil, source
}

func updSetProgress(p *updProgress) {
	updMu.Lock()
	updProg = p
	updMu.Unlock()
}

func updUpdateProgress(round int, done int64) {
	updMu.Lock()
	if updProg != nil {
		updProg.Round = round
		updProg.Done = done
	}
	updMu.Unlock()
}

// updProgressTicker 下载期间周期刷新已下字节（原版只在每轮起止更新，
// 一轮分段下载要几十秒，健康检查里 percent 会假死；这里补上实时刷新）。
func updProgressTicker(doneOf func() int64, roundOf func() int) chan struct{} {
	stop := make(chan struct{})
	go func() {
		t := time.NewTicker(500 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				updUpdateProgress(roundOf(), doneOf())
			}
		}
	}()
	return stop
}

// updFetchChannel 把某渠道的包拉到本地（原版 fetchChannel）。
// 每渠道只拉一个包（Linux 只拉 deb，331 起不再拉 AppImage）；
// 本地缓存名走 updLocalFileName（与远端约定名同名，全带版本号）。
func updFetchChannel(ch, version, tag string, assets []updAsset, quick *updQuick) (updChannelEntry, error) {
	return updFetchChannelFile(ch, version, tag, assets, quick, updLocalFileName(ch, version))
}

func updFetchChannelFile(ch, version, tag string, assets []updAsset, quick *updQuick, name string) (updChannelEntry, error) {
	empty := updChannelEntry{}
	dir := updChannelDir(ch)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return empty, err
	}
	apk := filepath.Join(dir, name)
	if st, err := os.Stat(apk); err == nil && st.Size() > 0 {
		return updChannelEntry{File: name, Size: st.Size(), Sha256: updFileSHA256(apk)}, nil
	}
	if env("APP_UPDATE_NO_DOWNLOAD", "") == "1" {
		return empty, fmt.Errorf("下载已禁用")
	}

	// 远端资产名以 API 资产列表为准（万一某次发布改了名）；没有资产列表
	//（atom 路径）就先按约定名拼，探测不到再回退 API 挑真实名（见下）。
	// name 是本地缓存名。
	assetName := updFileName(ch, version)
	expectSha := ""
	hit := updPickAsset(ch, version, assets)
	if hit != nil {
		assetName = hit.Name
		expectSha = updDigest(hit.Digest)
	}
	rawURL := updReleaseBase() + tag + "/" + url.PathEscape(assetName)

	remote := updProbeRemote(rawURL, quick)
	if (remote == nil || remote.Size == 0) && hit == nil {
		// atom 路径只有版本号、资产名是按约定拼的；某次发版改了资产名
		//（如 347 安卓/iOS 改带版本号），拼名就 404 探测不到，轮询重试
		// 多少轮都卡死。回退 GitHub API 拿该 tag 的真实资产列表，按渠道
		// 挑到真实资产名再探一次。hit 非空说明资产名本就来自 API/ webhook
		// 列表，再查 API 也是同一个名，不重复查。
		if info, err := updReleaseByTag(tag); err == nil {
			if real := updPickAsset(ch, version, info.Assets); real != nil && real.Name != assetName {
				log.Printf("[update] %s 拼名 %s 探测不到，API 资产名为 %s，改按真实名拉", ch, assetName, real.Name)
				assetName = real.Name
				expectSha = updDigest(real.Digest)
				rawURL = updReleaseBase() + tag + "/" + url.PathEscape(assetName)
				remote = updProbeRemote(rawURL, quick)
			}
		} else {
			log.Printf("[update] %s 拼名探测失败后查 API 资产列表也失败：%v", ch, err)
		}
	}
	if remote == nil || remote.Size == 0 {
		return empty, fmt.Errorf("所有源都探测不到包大小")
	}
	total := remote.Size
	if total > updMaxBytes {
		return empty, fmt.Errorf("更新包过大：%d 字节", total)
	}
	mode := "whole"
	if remote.Range {
		mode = "chunked"
	}
	updSetProgress(&updProgress{Channel: ch, Version: version, Mode: mode, Total: total})
	srcLabel := remote.Prefix
	if srcLabel == "" {
		srcLabel = "直连"
	}
	if remote.Range {
		log.Printf("[update] %s %s 共 %.1fMB，分 %d 段并发（探测源 %s）", ch, version, float64(total)/1048576, updChunkCount, srcLabel)
	} else {
		log.Printf("[update] %s %s 共 %.1fMB，单流（探测源 %s）", ch, version, float64(total)/1048576, srcLabel)
	}

	// 旧版留下的整体 .part 是从 0 顺序写下来的，前 N 字节都是对的，
	// 分段时按段切开当起步数据，不白扔。
	legacy := filepath.Join(dir, name+".part")
	var seed []byte
	if b, err := os.ReadFile(legacy); err == nil {
		seed = b
	}

	round := 0
	if !remote.Range {
		doneOf := func() int64 {
			if st, err := os.Stat(legacy); err == nil {
				return st.Size()
			}
			return 0
		}
		stop := updProgressTicker(doneOf, func() int { return round })
		finished := false
		for r := 0; r < updMaxRounds && !finished; r++ {
			round = r + 1
			_, source := updDownloadWhole(rawURL, legacy, r)
			done := doneOf()
			updUpdateProgress(round, done)
			finished = done >= total
			log.Printf("[update] %s 第 %d 轮（%s）：%.1fMB / %.1fMB", ch, round, source, float64(done)/1048576, float64(total)/1048576)
		}
		close(stop)
		if !finished {
			return empty, fmt.Errorf("%s 单流没下完（%.1fMB），下一轮续传", ch, float64(doneOf())/1048576)
		}
		_ = os.Remove(apk)
		if err := os.Rename(legacy, apk); err != nil {
			return empty, err
		}
	} else {
		chunkCount := int64(updChunkCount)
		if n := (total + 512*1024 - 1) / (512 * 1024); n < chunkCount {
			chunkCount = n
		}
		if chunkCount < 1 {
			chunkCount = 1
		}
		chunkSize := (total + chunkCount - 1) / chunkCount
		type chunk struct {
			start, end int64
			file       string
		}
		chunks := []chunk{}
		for i := int64(0); i < chunkCount; i++ {
			start := i * chunkSize
			end := start + chunkSize - 1
			if end > total-1 {
				end = total - 1
			}
			if start > end {
				break
			}
			file := filepath.Join(dir, fmt.Sprintf("%s.chunk%d.part", name, i))
			if seed != nil && int64(len(seed)) > start {
				if _, err := os.Stat(file); os.IsNotExist(err) {
					hi := start + (end - start + 1)
					if hi > int64(len(seed)) {
						hi = int64(len(seed))
					}
					if hi > start {
						_ = os.WriteFile(file, seed[start:hi], 0o644)
					}
				}
			}
			chunks = append(chunks, chunk{start, end, file})
		}
		if seed != nil {
			_ = os.Remove(legacy)
		}
		sizeOf := func(c chunk) int64 {
			st, err := os.Stat(c.file)
			if err != nil {
				return 0
			}
			if st.Size() > c.end-c.start+1 {
				return c.end - c.start + 1
			}
			return st.Size()
		}
		doneOf := func() int64 {
			var sum int64
			for _, c := range chunks {
				sum += sizeOf(c)
			}
			return sum
		}
		sources := updMirrors()
		stop := updProgressTicker(doneOf, func() int { return round })
		for r := 0; r < updMaxRounds; r++ {
			todo := []chunk{}
			for _, c := range chunks {
				if sizeOf(c) < c.end-c.start+1 {
					todo = append(todo, c)
				}
			}
			round = r + 1
			updUpdateProgress(round, doneOf())
			if len(todo) == 0 {
				break
			}
			log.Printf("[update] %s 第 %d 轮：%d/%d 段待补，已有 %.1fMB", ch, round, len(todo), len(chunks), float64(doneOf())/1048576)
			var wg sync.WaitGroup
			for idx, c := range todo {
				prefix := ""
				if len(sources) > 0 {
					// 每段起点错开一个源：同时把几个源都用上，不是排队等第一个超时
					prefix = sources[(r+idx)%len(sources)]
				}
				wg.Add(1)
				go func(c chunk, prefix string) {
					defer wg.Done()
					updFetchRange(rawURL, prefix, c.start, c.end, c.file)
				}(c, prefix)
			}
			wg.Wait()
		}
		close(stop)
		done := doneOf()
		updUpdateProgress(round, done)
		missing := 0
		for _, c := range chunks {
			if sizeOf(c) < c.end-c.start+1 {
				missing++
			}
		}
		if missing > 0 {
			return empty, fmt.Errorf("%s 还有 %d 段没下完，差 %.1fMB，下一轮接着续", ch, missing, float64(total-done)/1048576)
		}
		// 按顺序拼接分段到 .assembling 再改名，拼接中途崩了不污染正式包。
		assembling := apk + ".assembling"
		out, err := os.Create(assembling)
		if err != nil {
			return empty, err
		}
		for _, c := range chunks {
			data, err := os.ReadFile(c.file)
			if err != nil {
				out.Close()
				_ = os.Remove(assembling)
				return empty, fmt.Errorf("分段缺失：%s", filepath.Base(c.file))
			}
			if _, err := out.Write(data); err != nil {
				out.Close()
				_ = os.Remove(assembling)
				return empty, err
			}
		}
		if err := out.Close(); err != nil {
			_ = os.Remove(assembling)
			return empty, err
		}
		_ = os.Remove(apk)
		if err := os.Rename(assembling, apk); err != nil {
			return empty, err
		}
		for _, c := range chunks {
			_ = os.Remove(c.file)
		}
	}

	st, err := os.Stat(apk)
	if err != nil {
		return empty, err
	}
	size := st.Size()
	sha := updFileSHA256(apk)
	if size != total {
		_ = os.Remove(apk)
		return empty, fmt.Errorf("%s 大小不符（%d != %d）", ch, size, total)
	}
	// 文件头校验：APK/IPA 是 zip（PK），Windows 是 PE（MZ），Linux deb 是 ar 归档。
	// 反代维护页 / 404 页都过不了这一关。
	magic := []byte{0x50, 0x4b}
	kind := "APK"
	switch {
	case ch == "desktop":
		magic, kind = []byte{0x4d, 0x5a}, "EXE"
	case updIsLinux(ch):
		magic, kind = []byte("!<arch>\n"), "DEB"
	case ch == "ios":
		kind = "IPA"
	}
	head := make([]byte, len(magic))
	if f, err := os.Open(apk); err == nil {
		_, _ = io.ReadFull(f, head)
		f.Close()
	}
	if !bytes.Equal(head, magic) {
		_ = os.Remove(apk)
		return empty, fmt.Errorf("%s 下到的不是 %s（开头不是 %s），已丢弃", ch, kind, string(magic))
	}
	if expectSha != "" && sha != expectSha {
		_ = os.Remove(apk)
		return empty, fmt.Errorf("%s sha256 校验失败，已丢弃", ch)
	}
	updSetProgress(nil)
	log.Printf("[update] 已缓存 %s %s（%.1fMB）", ch, version, float64(size)/1048576)
	return updChannelEntry{File: name, Size: size, Sha256: sha}, nil
}

// updPrune 清理旧版本：每渠道只留最近 KEEP_VERSIONS 个，.part 超过一天也清掉。
func updPrune() {
	keep := updKeepVersions()
	for _, ch := range updChannels {
		dir := updChannelDir(ch)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		type pkg struct{ name, version string }
		pkgs := []pkg{}
		for _, e := range entries {
			name := e.Name()
			// 331 起 Linux 只发 deb：旧 AppImage 缓存直接删（只删 AppImage，不动 deb）。
			if strings.HasSuffix(strings.ToLower(name), ".appimage") {
				_ = os.Remove(filepath.Join(dir, name))
				continue
			}
			if updPruneNameRE.MatchString(name) {
				v := "0.0.0"
				if m := updPruneVerRE.FindStringSubmatch(name); m != nil {
					v = m[1]
				}
				pkgs = append(pkgs, pkg{name, v})
			}
			if strings.HasSuffix(name, ".part") {
				if st, err := e.Info(); err == nil && nowMs()-st.ModTime().UnixMilli() > 24*3600*1000 {
					_ = os.Remove(filepath.Join(dir, name))
				}
			}
		}
		sort.Slice(pkgs, func(i, j int) bool { return updCompare(pkgs[i].version, pkgs[j].version) > 0 })
		// 按版本组保留最近 KEEP_VERSIONS 个版本。
		seen := map[string]bool{}
		kept := 0
		for _, pkg := range pkgs {
			if !seen[pkg.version] {
				seen[pkg.version] = true
				kept++
			}
			if kept > keep {
				_ = os.Remove(filepath.Join(dir, pkg.name))
			}
		}
	}
}

// ---------- 轮询 / 重试 / 快车道 ----------

func updLoadManifest() {
	var m updManifest
	if readJSON(updManifestPath(), &m) {
		if m.Channels == nil {
			m.Channels = map[string]updChannelEntry{}
		}
		updMu.Lock()
		updData = m
		updMu.Unlock()
	}
}

func updSaveManifest(m updManifest) {
	_ = writeJSONAtomic(updManifestPath(), &m)
}

// updPoll 立即跑一轮；正在跑就复用同一轮，不并发抢带宽。返回是否新启动。
func updPoll() bool {
	updMu.Lock()
	if updPolling {
		updMu.Unlock()
		return false
	}
	updPolling = true
	updMu.Unlock()
	go updRunPoll()
	return true
}

// updCheckNow 手动触发：channel 决定先下哪个渠道（focus 排最前、其余随后补，
// 当前渠道不排除）；正在跑也更新 focus，下一轮生效。
func updCheckNow(channel string) (started, running, disabled bool, focus string) {
	if updKnownChannel(channel) {
		focus = channel
	}
	if focus != "" && !updEnabled(focus) {
		return false, false, true, focus
	}
	updMu.Lock()
	updFocus = focus
	running = updPolling
	if !running {
		updPolling = true
	}
	updMu.Unlock()
	if focus != "" {
		log.Printf("[update] 手动检查（优先 %s）", focus)
	} else {
		log.Printf("[update] 手动检查")
	}
	if !running {
		go updRunPoll()
	}
	return !running, true, false, focus
}

// updScheduleRetry 短间隔重试；没 start 过就不排（单测里别留定时器）。
func updScheduleRetry(ms int64) {
	if ms < 5000 {
		ms = 5000
	}
	updMu.Lock()
	defer updMu.Unlock()
	if updRetryTimer != nil || !updStarted {
		return
	}
	updRetryTimer = time.AfterFunc(time.Duration(ms)*time.Millisecond, func() {
		updMu.Lock()
		updRetryTimer = nil
		updMu.Unlock()
		updPoll()
	})
}

func updWakeSnapshot() *updWake {
	updMu.RLock()
	defer updMu.RUnlock()
	if updWakeData == nil {
		return nil
	}
	cp := *updWakeData
	return &cp
}

func updRunPoll() {
	defer func() {
		updMu.Lock()
		updPolling = false
		updProg = nil
		updMu.Unlock()
	}()

	anyEnabled := false
	for _, ch := range updChannels {
		if updEnabled(ch) {
			anyEnabled = true
			break
		}
	}
	if !anyEnabled {
		return // 全关：连版本查询都不发，省流量
	}

	func() {
		info, err := updDiscover(updWakeSnapshot())
		if err != nil {
			log.Printf("[update] 检查失败：%v", err)
			return
		}
		if len(info.Assets) > 0 {
			// 顺手喂客户端 latest 缓存，登录页直链不用再打 API。
			updCacheStore(updRelease{TagName: info.Tag, Assets: info.Assets})
		}
		manifest := updManifestCopy()
		previous := manifest.Version
		// webhook 会重复投递，也可能有人手滑点了旧版本发布：
		// 旧 tag 不能把清单倒回去，更不能为此白下一个旧包。
		if manifest.Version != "" && updCompare(info.Version, manifest.Version) < 0 {
			log.Printf("[update] 忽略旧版本 %s（当前已是 %s）", info.Version, manifest.Version)
			updMu.Lock()
			if updWakeData != nil && updCompare(updWakeData.Version, manifest.Version) < 0 {
				updWakeData = nil
			}
			updMu.Unlock()
			return
		}
		if manifest.Version == "" || updCompare(info.Version, manifest.Version) > 0 {
			manifest = updManifest{
				Version: info.Version, Tag: info.Tag, Notes: info.Notes,
				FetchedAt: nowMs(), Channels: map[string]updChannelEntry{},
			}
		} else {
			if info.Notes != "" {
				manifest.Notes = info.Notes
			}
			manifest.Tag = info.Tag
			if manifest.Channels == nil {
				manifest.Channels = map[string]updChannelEntry{}
			}
		}
		updPublishManifest(manifest)

		// 手动点「检查更新」的那个渠道排前面，其余渠道随后补（focus 本身不排除）。
		updMu.RLock()
		focus := updFocus
		updMu.RUnlock()
		order := append([]string{}, updChannels...)
		if updKnownChannel(focus) {
			order = []string{focus}
			for _, ch := range updChannels {
				if ch != focus {
					order = append(order, ch)
				}
			}
		}

		for _, ch := range order {
			if !updEnabled(ch) {
				continue // 管理员关掉的渠道不拉包
			}
			// 已经在盘上（含手动投递）就不重复下。
			if local := updFirstLocal(ch); local != nil && updCompare(local.Version, info.Version) == 0 {
				manifest.Channels[ch] = updChannelEntry{
					File: local.File, Size: local.Size,
					Sha256: updFileSHA256(filepath.Join(updChannelDir(ch), local.File)),
				}
				updPublishManifest(manifest)
				continue
			}
			// 可后补渠道还没发安装包时直接跳过，不要拖慢手机/电视的更新。
			if updOptionalSkip[ch] && len(info.Assets) > 0 && !updHasAsset(info.Assets, ch) {
				continue
			}
			// 8 个渠道全拉包。
			var quick *updQuick
			updMu.RLock()
			if updWakeData != nil {
				// 快车道：只探两个源，每轮换个起点
				quick = &updQuick{Limit: 2, Offset: updWakeRound}
			}
			updMu.RUnlock()
			entry, err := updFetchChannel(ch, info.Version, info.Tag, info.Assets, quick)
			if err != nil {
				log.Printf("[update] %s 拉取失败：%v", ch, err)
				// 保留上一版记录，清掉不属于当前版本/已停发格式（旧 AppImage）的条目。
				if old, ok := manifest.Channels[ch]; ok &&
					(!strings.Contains(old.File, info.Version) || !updFileRE.MatchString(old.File)) {
					delete(manifest.Channels, ch)
				}
			} else {
				manifest.Channels[ch] = entry
			}
			updPublishManifest(manifest)
		}
		manifest.FetchedAt = nowMs()
		updPublishManifest(manifest)
		updSaveManifest(manifest)
		updPrune()
		if previous != manifest.Version {
			log.Printf("[update] 当前最新版本 %s", manifest.Version)
		}
	}()

	// finally：有渠道还没落地就短间隔重试，不干等 10 分钟。
	manifest := updManifestCopy()
	ready := true
	for _, ch := range updRequired {
		if !updEnabled(ch) {
			continue
		}
		entry, ok := manifest.Channels[ch]
		if !ok || entry.File == "" {
			ready = false
			break
		}
		if _, err := os.Stat(filepath.Join(updChannelDir(ch), entry.File)); err != nil {
			ready = false
			break
		}
	}
	quick := false
	updMu.Lock()
	if updWakeData != nil {
		done := ready && manifest.Version != "" && updCompare(manifest.Version, updWakeData.Version) >= 0
		wakeRounds := envInt64("APP_UPDATE_WAKE_ROUNDS", 24)
		switch {
		case done:
			log.Printf("[update] %s 已就绪，退出快车道", updWakeData.Version)
			updWakeData = nil
		case int64(updWakeRound) >= wakeRounds:
			log.Printf("[update] %s 快车道跑了 %d 轮还没齐，交回常规轮询", updWakeData.Version, wakeRounds)
			updWakeData = nil
		default:
			updWakeRound++
			quick = true
		}
	}
	updMu.Unlock()
	if quick {
		updScheduleRetry(envInt64("APP_UPDATE_WAKE_RETRY_MS", 5000))
	} else if !ready {
		updScheduleRetry(envInt64("APP_UPDATE_RETRY_MS", 60000))
	}
}

func initAppUpdater() {
	// 330 渠道清理：删旧分设备渠道的自动下载/登录页缓存目录（只删这四个渠道目录，
	// 不动其它数据）；旧包不再分发，留着只占磁盘。重复启动时目录已不存在，无副作用。
	for _, old := range []string{"mobile", "pad", "tv", "tvlegacy"} {
		_ = os.RemoveAll(filepath.Join(updRoot(), old))
		_ = os.RemoveAll(filepath.Join(cfg.DataDir, "client-download", old))
	}
	// 332 Linux 单包单渠道：旧 linux-arm64 分架构缓存目录整体删（不再分类），
	// linux 目录里只删旧 AppImage 缓存文件（不动 deb/其它文件）。
	_ = os.RemoveAll(filepath.Join(updRoot(), "linux-arm64"))
	_ = os.RemoveAll(filepath.Join(cfg.DataDir, "client-download", "linux-arm64"))
	for _, ch := range []string{"linux"} {
		for _, dir := range []string{updChannelDir(ch), updClientCacheDir(ch)} {
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, e := range entries {
				low := strings.ToLower(e.Name())
				if strings.HasSuffix(low, ".appimage") || strings.Contains(low, ".appimage.") {
					_ = os.Remove(filepath.Join(dir, e.Name()))
				}
			}
		}
	}
	// 347 iOS 通用包：只留一个 ios 渠道，旧 Veyra-iOS-<版本>.ipa 缓存删掉，
	// 只分发 Veyra-iOS-iPad-<版本>.ipa（手机/平板自动识别）。
	for _, dir := range []string{updChannelDir("ios"), updClientCacheDir("ios")} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			low := strings.ToLower(e.Name())
			if strings.HasPrefix(low, "veyra-ios-") && !strings.HasPrefix(low, "veyra-ios-ipad-") {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
	}
	_ = os.MkdirAll(updRoot(), 0o755)
	for _, ch := range updChannels {
		_ = os.MkdirAll(updChannelDir(ch), 0o755)
	}
	updLoadManifest()

	first := envInt64("APP_UPDATE_FIRST_DELAY_MS", 20000)
	period := envInt64("APP_UPDATE_POLL_MS", 600000)
	if first < 0 {
		first = 0
	}
	if period <= 0 {
		period = 600000
	}
	updMu.Lock()
	updStarted = true
	updMu.Unlock()
	go func() {
		if first > 0 {
			time.Sleep(time.Duration(first) * time.Millisecond)
		}
		updPoll()
		t := time.NewTicker(time.Duration(period) * time.Millisecond)
		defer t.Stop()
		for range t.C {
			updPoll()
		}
	}()
}

// updWakeRelease webhook 入口：发版瞬间把这一版排上队（原版 wake）。
// 正在 poll 也没关系：当前这轮收尾时会看到 wake 并接着打快车道。
func updWakeRelease(tag, body string, assets []updAsset) bool {
	tag = strings.TrimSpace(tag)
	if !updTagRE.MatchString(tag) {
		return false
	}
	if assets == nil {
		assets = []updAsset{}
	}
	version := updVersionOf(tag)
	updMu.Lock()
	updWakeData = &updWake{Tag: tag, Version: version, Notes: updNotes(body), Assets: assets, At: nowMs()}
	updWakeRound = 0
	updMu.Unlock()
	note := "还缺包，秒级重试"
	if updHasApks(assets, version) {
		note = "通用包都在"
	}
	log.Printf("[update] webhook 触发 %s（附件 %d 个，%s）", tag, len(assets), note)
	updPoll()
	return true
}

// ---------- 状态 / 快照 ----------

func updStatus(channel, currentVersion string) map[string]any {
	current := updVersionOf(currentVersion)
	if !updEnabled(channel) {
		return map[string]any{"status": "disabled", "version": current}
	}
	data := updManifestCopy()
	if data.Version == "" {
		var m updManifest
		if readJSON(updManifestPath(), &m) && m.Version != "" {
			data = m
		}
	}
	available := func(v, file string, size int64, sha, notes string) map[string]any {
		return map[string]any{
			"status": "available", "version": v, "size": size, "sha256": sha,
			"url":   "/api/app-download/" + channel + "/" + url.PathEscape(file),
			"notes": notes, "source": "server",
		}
	}

	if data.Version == "" {
		// 还没有清单：看看目录里有没有手动丢进来的包。
		local := updFirstLocal(channel)
		if local != nil && updCompare(local.Version, current) > 0 {
			return available(local.Version, local.File, local.Size, "", "")
		}
		if local != nil && current != "" {
			return map[string]any{"status": "current", "version": current}
		}
		return map[string]any{"status": "none"}
	}
	if current != "" && updCompare(data.Version, current) <= 0 {
		return map[string]any{"status": "current", "version": current}
	}

	entry := data.Channels[channel]
	if entry.File != "" && updFileRE.MatchString(entry.File) {
		if st, err := os.Stat(filepath.Join(updChannelDir(channel), entry.File)); err == nil {
			size := entry.Size
			if size == 0 {
				size = st.Size()
			}
			return available(data.Version, entry.File, size, entry.Sha256, data.Notes)
		}
	}
	// 可后补渠道拿不到本渠道的包时，只报这个渠道真正有的版本，
	// 别把手机/电视的版本号当桌面最新版回（提示有新版却装不上）。
	if !updIsRequired(channel) {
		local := updFirstLocal(channel)
		if local != nil && updCompare(local.Version, current) > 0 {
			return available(local.Version, local.File, local.Size, "", "")
		}
		v := current
		if v == "" && local != nil {
			v = local.Version
		}
		if v == "" {
			v = data.Version
		}
		return map[string]any{"status": "current", "version": v}
	}
	// 知道有新版本但还没拉到包：客户端据此回退 GitHub，界面不用等。
	return map[string]any{"status": "preparing", "version": data.Version}
}

func updProgressMapLocked() any {
	// 调用方须持有 updMu（读锁即可）。
	p := updProg
	if p == nil {
		return nil
	}
	percent := 0
	if p.Total > 0 {
		percent = int((p.Done*100 + p.Total/2) / p.Total)
	}
	return map[string]any{
		"channel": p.Channel, "version": p.Version, "mode": p.Mode, "round": p.Round,
		"total": p.Total, "done": p.Done, "percent": percent,
		// 是不是 webhook 拉起来的快车道（5 秒一轮），排查「为什么现在在下载」用
		"quick": updWakeData != nil,
	}
}

func updSnapshot() map[string]any {
	data := updManifestCopy()
	updMu.RLock()
	polling := updPolling
	focus := updFocus
	progress := updProgressMapLocked()
	var wake any
	if updWakeData != nil {
		wake = map[string]any{"tag": updWakeData.Tag, "version": updWakeData.Version}
	}
	updMu.RUnlock()

	channels := map[string]any{}
	for _, ch := range updChannels {
		entry := data.Channels[ch]
		enabled := updEnabled(ch)
		ready := false
		if entry.File != "" && updFileRE.MatchString(entry.File) {
			if st, err := os.Stat(filepath.Join(updChannelDir(ch), entry.File)); err == nil && st.Size() > 0 {
				ready = true
			}
		}
		ver := ""
		if ready {
			ver = data.Version
		}
		channels[ch] = map[string]any{
			"enabled": enabled, "ready": enabled && ready, "file": entry.File,
			"version": ver, "size": entry.Size,
		}
	}
	var version any
	if data.Version != "" {
		version = data.Version
	}
	var focusVal any
	if focus != "" {
		focusVal = focus
	}
	return map[string]any{
		"version": version, "notes": data.Notes, "checkedAt": data.FetchedAt,
		"channels": channels, "polling": polling, "focus": focusVal,
		"progress": progress, "wake": wake,
	}
}

func updateProgressSnapshot() any {
	updMu.RLock()
	defer updMu.RUnlock()
	return updProgressMapLocked()
}

// ---------- 路由 ----------

func registerUpdateRoutes(r *router) {
	r.GET("/api/app/download-channels", handleAppDownloadChannels)
	r.GET("/api/app-update", handleAppUpdate)
	r.GET("/api/app/latest", handleAppLatest)
	r.POST("/api/update/check", handleUpdateCheck)
	r.GET("/api/update/progress", handleUpdateProgress)
	r.GET("/api/app-download/:channel/:file", handleAppDownload)
	r.GET("/api/update/apk", handleUpdateAPK)
	r.GET("/api/client-download/:channel", handleClientDownload)
	r.POST("/api/hook/release", handleReleaseHook)
}

// 登录页下载入口保留全部：开=后端分发，关=GitHub 直链（公开只读）。
func handleAppDownloadChannels(c *Ctx) {
	channels := map[string]any{}
	disabled := []string{}
	for _, ch := range updChannels {
		en := updEnabled(ch)
		channels[ch] = en
		if !en {
			disabled = append(disabled, ch)
		}
	}
	github := map[string]string{}
	if len(disabled) > 0 {
		rel, _ := updLatestCachedFast()
		tag := rel.TagName
		if tag == "" {
			tag = updManifestCopy().Tag
		}
		for _, ch := range disabled {
			github[ch] = updGithubURL(ch, "", rel, tag)
			if ch == "linux" {
				github[ch+":deb"] = updGithubURL(ch, "deb", rel, tag)
			}
		}
	}
	jsonOK(c, map[string]any{"channels": channels, "github": github})
}

func handleAppUpdate(c *Ctx) {
	channel := c.query("channel")
	if channel != "android" {
		// 旧分设备渠道（mobile/pad/tv/tvlegacy）已停发：回 none 让客户端回退 GitHub
		// 兜底（328 靠它更新到 329，再经 329 弹窗迁移通用包），绝不发错包。
		jsonOK(c, map[string]any{"status": "none", "version": c.query("current")})
		return
	}
	if !updEnabled(channel) {
		// 关掉的渠道不走后端分发，改 GitHub Release 直链（省后端流量，用户仍能下）。
		jsonOK(c, map[string]any{"status": "disabled", "version": c.query("current")})
		return
	}
	current := strings.TrimSpace(c.query("current"))
	jsonOK(c, updStatus(channel, current))
}

// 桌面端更新检测：跟 /api/app-update 同一个缓存，只是要 exe 和完整下载地址。
func handleAppLatest(c *Ctx) {
	platform := c.query("platform")
	current := strings.TrimSpace(c.query("current"))
	if platform == "linux-arm64" {
		platform = "linux" // 332 起单 deb 双架构，旧 arm64 桌面端也拿这一个包
	}
	switch platform {
	case "desktop", "linux", "ios", "android":
	default:
		// 旧渠道/未知 platform：安全回 current，不发错包
		jsonOK(c, map[string]any{"version": current, "url": "", "size": 0, "notes": "", "ready": true})
		return
	}
	if !updEnabled(platform) {
		jsonOK(c, map[string]any{"version": current, "url": "", "size": 0, "notes": "", "ready": true, "disabled": true})
		return
	}
	st := updStatus(platform, current)
	if asString(st["status"]) == "available" {
		jsonOK(c, map[string]any{
			"version": st["version"], "url": st["url"], "size": st["size"],
			"notes": st["notes"], "ready": true,
		})
		return
	}
	v := asString(st["version"])
	if v == "" {
		v = current
	}
	jsonOK(c, map[string]any{
		"version": v, "url": "", "size": 0, "notes": "",
		"ready": asString(st["status"]) != "preparing",
	})
}

// 手动触发检查/下载：立即返回，进度看 /api/update/progress。
func handleUpdateCheck(c *Ctx) {
	raw := strings.ToLower(c.query("channel"))
	channel := "all"
	if updKnownChannel(raw) {
		channel = raw
	}
	started, running, disabled, focus := updCheckNow(channel)
	if disabled {
		jsonOK(c, map[string]any{"ok": true, "channel": channel, "started": false, "disabled": true})
		return
	}
	var focusVal any
	if focus != "" {
		focusVal = focus
	}
	jsonOK(c, map[string]any{
		"ok": true, "channel": channel, "started": started, "running": running,
		"focus": focusVal, "snapshot": updSnapshot(),
	})
}

func handleUpdateProgress(c *Ctx) {
	out := map[string]any{"ok": true}
	for k, v := range updSnapshot() {
		out[k] = v
	}
	jsonOK(c, out)
}

// 更新包下载：只发清单里登记过的文件（fileOf 白名单 + 路径校验），支持 Range 续传。
func handleAppDownload(c *Ctx) {
	ch := c.param("channel")
	file := c.param("file")
	if !updEnabled(ch) {
		redirect(c, updGithubForRequest(ch, ""))
		return
	}
	p := updFileOf(ch, file)
	if p == "" {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "更新包不存在或还没准备好"})
		return
	}
	serveUpdateFile(c, p, file)
}

func serveUpdateFile(c *Ctx, path, name string) {
	if strings.HasSuffix(strings.ToLower(name), ".exe") {
		c.W.Header().Set("Content-Type", "application/vnd.microsoft.portable-executable")
	} else {
		c.W.Header().Set("Content-Type", "application/vnd.android.package-archive")
	}
	c.W.Header().Set("Content-Disposition", `attachment; filename="`+filepath.Base(name)+`"`)
	c.W.Header().Set("Cache-Control", "public, max-age=604800, immutable")
	f, err := os.Open(path)
	if err != nil {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "更新包不存在"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "更新包不存在"})
		return
	}
	http.ServeContent(c.W, c.R, filepath.Base(name), st.ModTime(), f)
}

func redirect(c *Ctx, target string) {
	if target == "" {
		target = updFallbackURL()
	}
	c.W.Header().Set("Location", target)
	c.W.WriteHeader(http.StatusFound)
}

// ---------- 登录页下载后端缓存（index.js /api/client-download + /api/update/apk） ----------

// 同渠道并发下载串行化：第一个请求拉包落缓存，其余等它下完直接命中缓存，
// 不像原版那样多个请求共用一个 .tmp 互相踩。
var updClientDlMu sync.Mutex
var updClientDlLocks = map[string]*sync.Mutex{}

func updClientLock(key string) *sync.Mutex {
	updClientDlMu.Lock()
	defer updClientDlMu.Unlock()
	m, ok := updClientDlLocks[key]
	if !ok {
		m = &sync.Mutex{}
		updClientDlLocks[key] = m
	}
	return m
}

// updClientFetchAsset 把 GitHub 资产拉回 client-download/<ch>/ 缓存再返回路径。
// 镜像轮换 + .tmp 断点续传；成功后只保留当前版本包，清同渠道旧包。
func updClientFetchAsset(ch string, asset updAsset) (string, error) {
	name := asset.Name
	if filepath.Base(name) != name || !updPkgNameRE.MatchString(name) {
		return "", fmt.Errorf("资产名异常: %s", name)
	}
	dir := updClientCacheDir(ch)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	finalFile := filepath.Join(dir, name)
	if st, err := os.Stat(finalFile); err == nil && st.Size() > 100000 {
		// 同名缓存可能是资产被替换/重传前的旧包，必须按大小+digest 核对，
		// 对不上就删掉重下，绝不把旧包当新版发出去。
		if (asset.Size == 0 || st.Size() == asset.Size) &&
			(updDigest(asset.Digest) == "" || updFileSHA256(finalFile) == updDigest(asset.Digest)) {
			return finalFile, nil
		}
		_ = os.Remove(finalFile)
		_ = os.Remove(finalFile + ".tmp")
	}
	if asset.BrowserDownloadURL == "" {
		return "", fmt.Errorf("资产没有下载地址")
	}
	tmp := finalFile + ".tmp"
	sources := updMirrors()
	if len(sources) == 0 {
		sources = []string{""}
	}
	var lastErr error
	// 每轮换一个源续传；源忽略 Range 把整包追加到 .tmp 后面导致超长时，
	// 删掉 .tmp 从头再来一轮。
	for attempt := 0; attempt < len(sources)+1; attempt++ {
		prefix := sources[attempt%len(sources)]
		args := []string{"-s", "-L", "--fail", "--connect-timeout", "15", "-m", "600", "-o", tmp, "-C", "-"}
		args = updCurlProxyArgs(args)
		args = append(args, prefix+asset.BrowserDownloadURL)
		_, err := updCurl(args, 660*time.Second, 64<<10)
		st, statErr := os.Stat(tmp)
		if statErr == nil && asset.Size > 0 && st.Size() > asset.Size {
			_ = os.Remove(tmp)
			lastErr = fmt.Errorf("续传数据超长，已丢弃重试")
			continue
		}
		if err == nil && statErr == nil && st.Size() >= 100000 &&
			(asset.Size == 0 || st.Size() == asset.Size) {
			// .tmp 可能是旧包残片续出来的：digest 对不上整份丢弃重下。
			if d := updDigest(asset.Digest); d != "" && updFileSHA256(tmp) != d {
				_ = os.Remove(tmp)
				lastErr = fmt.Errorf("下载包 sha256 校验失败，已丢弃重试")
				continue
			}
			if rerr := os.Rename(tmp, finalFile); rerr != nil {
				return tmp, nil // 落盘失败不影响本次下载
			}
			// 只保留当前版本包，清掉同渠道旧版本，避免发新版后磁盘堆积。
			if entries, err := os.ReadDir(dir); err == nil {
				for _, e := range entries {
					if e.Name() != name && updPruneNameRE.MatchString(e.Name()) {
						_ = os.Remove(filepath.Join(dir, e.Name()))
					}
				}
			}
			return finalFile, nil
		}
		if err != nil {
			lastErr = err
		} else {
			lastErr = fmt.Errorf("包体不完整")
		}
		// .tmp 留着，下一轮/下个请求接着续。
	}
	return "", lastErr
}

func updClientContentType(ch, format, name string) string {
	switch {
	case ch == "desktop" || strings.HasSuffix(strings.ToLower(name), ".exe"):
		return "application/vnd.microsoft.portable-executable"
	case format == "deb" || strings.HasSuffix(strings.ToLower(name), ".deb"):
		return "application/vnd.debian.binary-package"
	case ch == "linux":
		return "application/vnd.debian.binary-package"
	case ch == "ios":
		return "application/octet-stream"
	default:
		return "application/vnd.android.package-archive"
	}
}

func updSendClientFile(c *Ctx, ch, format, path, name string) {
	c.W.Header().Set("Content-Type", updClientContentType(ch, format, name))
	c.W.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
	// 版本会更新，禁用长期缓存，避免浏览器拿旧包。
	c.W.Header().Set("Cache-Control", "no-cache")
	f, err := os.Open(path)
	if err != nil {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "更新包不存在"})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "更新包不存在"})
		return
	}
	http.ServeContent(c.W, c.R, name, st.ModTime(), f)
}

// 登录页「下载客户端」：按渠道从本域名直发，版本永远跟最新发布走。
// ① 优先发后台已拉好的最新版；② 后端没有就查 GitHub 最新发布、
// 按渠道匹配资产、后端拉回缓存再发；拉不到才 302 让浏览器直连 GitHub。
func handleClientDownload(c *Ctx) {
	ch := c.param("channel")
	if ch == "linux-arm64" {
		ch = "linux" // 332 起单 deb 双架构，旧分架构下载链接落到单包
	}
	if !updKnownChannel(ch) {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "客户端不存在"})
		return
	}
	format := ""
	if ch == "linux" {
		format = "deb" // Linux 只发单 deb，format=appimage 旧链接也落这一个包
	}
	if !updEnabled(ch) {
		redirect(c, updGithubForRequest(ch, format))
		return
	}

	// ① 优先：清单里该渠道的最新版本地包（安卓内部缓存名带版本号、Linux 是 deb；
	// 旧清单若还指着 AppImage，白名单正则会挡下、落到下面按 deb 重拉）。
	entry := updManifestCopy().Channels[ch]
	if entry.File != "" && filepath.Base(entry.File) == entry.File && updFileRE.MatchString(entry.File) {
		local := filepath.Join(updChannelDir(ch), entry.File)
		if st, err := os.Stat(local); err == nil && st.Size() > 100000 {
			updSendClientFile(c, ch, format, local, entry.File)
			return
		}
	}

	// ② 后端没有：查 GitHub 最新发布（5 分钟缓存），后端拉回缓存再发。
	rel, err := updLatestCached()
	if err != nil {
		redirect(c, updFallbackURL())
		return
	}
	var asset *updAsset
	for i := range rel.Assets {
		if updClientMatches(ch, rel.Assets[i].Name, format) {
			asset = &rel.Assets[i]
			break
		}
	}
	if asset == nil || asset.BrowserDownloadURL == "" {
		redirect(c, updFallbackURL())
		return
	}
	lock := updClientLock(ch + ":" + format)
	lock.Lock()
	path, ferr := updClientFetchAsset(ch, *asset)
	lock.Unlock()
	if ferr != nil {
		// 后端拉不到就 302 让浏览器直连 GitHub 资产，不给用户吃 502。
		redirect(c, asset.BrowserDownloadURL)
		return
	}
	updSendClientFile(c, ch, format, path, asset.Name)
}

// 最新 APK 下载：WebUI 一键获取。先发后端已缓存的包，缓存没就绪时
// 后端拉回缓存再发，保证刚发布、后台还没拉到时 WebUI 仍然能用。
func handleUpdateAPK(c *Ctx) {
	// WebUI 一键下最新 APK：330 起只有通用包，channel 参数不再分道
	channel := "android"
	data := updManifestCopy()
	entry := data.Channels[channel]
	if entry.File != "" {
		if p := updFileOf(channel, entry.File); p != "" {
			c.W.Header().Set("X-Apk-Version", data.Tag)
			serveUpdateFile(c, p, entry.File)
			return
		}
	}
	rel, err := updLatestCached()
	if err != nil {
		writeJSON(c.W, http.StatusBadGateway, map[string]any{"error": "查询最新版本失败: " + err.Error()})
		return
	}
	asset := updPickAsset(channel, updVersionOf(rel.TagName), rel.Assets)
	if asset == nil || asset.BrowserDownloadURL == "" {
		writeJSON(c.W, http.StatusBadGateway, map[string]any{"error": "发布中没有该渠道的 APK 资产"})
		return
	}
	lock := updClientLock(channel + ":")
	lock.Lock()
	path, ferr := updClientFetchAsset(channel, *asset)
	lock.Unlock()
	if ferr != nil {
		writeJSON(c.W, http.StatusBadGateway, map[string]any{"error": "下载 APK 失败: " + ferr.Error()})
		return
	}
	c.W.Header().Set("X-Apk-Version", rel.TagName)
	serveUpdateFile(c, path, asset.Name)
}

// ---------- GitHub Release Webhook（release-hook.js） ----------

func updVerifySignature(secret string, raw []byte, header string) bool {
	if secret == "" || header == "" {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write(raw)
	expect := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	given := strings.TrimSpace(header)
	if len(given) != len(expect) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(given), []byte(expect)) == 1
}

func handleReleaseHook(c *Ctx) {
	// 没配 GITHUB_WEBHOOK_SECRET 时这个端点等于不存在（404），公网扫描摸不到东西。
	secret := cfg.WebhookSecret
	if secret == "" {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	raw, err := io.ReadAll(io.LimitReader(c.R.Body, 4<<20))
	if err != nil {
		writeJSON(c.W, http.StatusBadRequest, map[string]any{"error": "读取 body 失败"})
		return
	}
	event := c.R.Header.Get("x-github-event")
	if event == "ping" {
		jsonOK(c, map[string]any{"ok": true, "pong": true})
		return
	}
	if event != "release" {
		writeJSON(c.W, http.StatusAccepted, map[string]any{"ok": false, "ignored": event})
		return
	}
	// 验签按收到的原始字节算，不能用重新序列化的 JSON。
	if !updVerifySignature(secret, raw, c.R.Header.Get("x-hub-signature-256")) {
		log.Printf("[hook] release 签名不对，已拒绝 %s", c.R.RemoteAddr)
		writeJSON(c.W, http.StatusUnauthorized, map[string]any{"error": "签名不对"})
		return
	}
	var payload struct {
		Action  string `json:"action"`
		Release *struct {
			TagName string     `json:"tag_name"`
			Body    string     `json:"body"`
			Assets  []updAsset `json:"assets"`
		} `json:"release"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		writeJSON(c.W, http.StatusAccepted, map[string]any{"ok": false, "ignored": "no release"})
		return
	}
	// 只认 published / released：draft 的资产用公开 URL 下不到（404），提前拉只会白重试。
	if (payload.Action != "published" && payload.Action != "released") ||
		payload.Release == nil || !updTagRE.MatchString(strings.TrimSpace(payload.Release.TagName)) {
		ignored := payload.Action
		if ignored == "" {
			ignored = "no release"
		}
		writeJSON(c.W, http.StatusAccepted, map[string]any{"ok": false, "ignored": ignored})
		return
	}
	accepted := updWakeRelease(payload.Release.TagName, payload.Release.Body, payload.Release.Assets)
	log.Printf("[hook] release %s %s %s", payload.Action, payload.Release.TagName,
		map[bool]string{true: "已排进下载队列", false: "tag 不认识，忽略"}[accepted])
	// 立刻回 2xx：GitHub 只等 10 秒，下载要跑几十秒，不能把它拖在这儿。
	writeJSON(c.W, http.StatusAccepted, map[string]any{"ok": accepted})
}
