package main

import (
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

// 更新分发：从 GitHub Releases 发现最新版本，落 manifest 到 <dataDir>/app-update/latest.json，
// 并把 mobile/tv 两个必需渠道的包拉到本地；客户端优先从本机下载，缺失时 302 回 GitHub。
// 与 Node 版 app-updater.js / release-hook.js 的接口和规则保持一致，但不需要第三方依赖。

const (
	updRepo        = "gybeyond1/Veyra"
	updLatestAPI   = "https://api.github.com/" + updRepo + "/releases/latest"
	updReleaseBase = "https://github.com/" + updRepo + "/releases/download/"
	updFallbackURL = "https://github.com/" + updRepo + "/releases/latest"
)

var (
	updChannels = []string{"mobile", "tv", "tvlegacy", "desktop", "pad", "linux", "linux-arm64", "ios"}
	updRequired = []string{"mobile", "tv"}
)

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
	Channel string `json:"channel"`
	Version string `json:"version"`
	Total   int64  `json:"total"`
	Done    int64  `json:"done"`
	Percent int    `json:"percent"`
}

type updWake struct {
	Tag     string     `json:"tag"`
	Version string     `json:"version"`
	Notes   string     `json:"notes"`
	Assets  []updAsset `json:"assets"`
	At      int64      `json:"at"`
}

type updLocalVersion struct {
	Version string
	File    string
	Size    int64
}

// 全局状态：updMu 保护 manifest / polling / progress / wake / focus。
var (
	updMu       sync.RWMutex
	updData     updManifest
	updPolling  bool
	updProg     *updProgress
	updWakeData *updWake
	updFocus    string

	// GitHub latest 的 5 分钟内存缓存，避免每个下载请求都打 API。
	updCacheMu  sync.Mutex
	updCacheAt  int64
	updCacheRel updRelease
)

var (
	updTagRE       = regexp.MustCompile(`^v\d+\.\d+\.\d+$`)
	updFileRE      = regexp.MustCompile(`^Veyra(?:-TV(?:-Legacy)?|-Desktop|-Pad|-Linux|-iOS)?-\d+\.\d+\.\d+(?:-arm64)?\.(?:apk|exe|AppImage|ipa)$`)
	updLocalNameRE = regexp.MustCompile(`^Veyra(?:-TV(?:-Legacy)?|-Desktop|-Pad|-Linux|-iOS)?-(\d+\.\d+\.\d+)(?:-arm64)?\.(?:apk|exe|AppImage|ipa)$`)
	updLegacyRE    = regexp.MustCompile(`(?i)tv[-_.]?legacy`)
	updPadRE       = regexp.MustCompile(`(?i)(^|[-_.])pad([-_.]|$)`)
	updTVRE        = regexp.MustCompile(`(?i)(^|[-_.])tv([-_.]|$)`)
	updArmAppRE    = regexp.MustCompile(`(?i)-arm64\.AppImage$`)
	updArmPkgRE    = regexp.MustCompile(`(?i)-arm64\.(AppImage|deb)$`)
	updBRRE        = regexp.MustCompile(`(?i)<br\s*/?>`)
	updBlockEndRE  = regexp.MustCompile(`(?i)</(p|li|h\d|div)>`)
	updHTMLTagRE   = regexp.MustCompile(`<[^>]+>`)
)

// ---------- 路径 / 基础工具 ----------

func updRoot() string                { return filepath.Join(cfg.DataDir, "app-update") }
func updManifestPath() string        { return filepath.Join(updRoot(), "latest.json") }
func updChannelDir(ch string) string { return filepath.Join(updRoot(), ch) }

// updEnabled：管理员按渠道开关，缺省（键不存在）视为开启，与 Node 版 channelEnabled 一致。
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

func updFileName(ch, v string) string {
	switch ch {
	case "tvlegacy":
		return "Veyra-TV-Legacy-" + v + ".apk"
	case "pad":
		return "Veyra-Pad-" + v + ".apk"
	case "tv":
		return "Veyra-TV-" + v + ".apk"
	case "desktop":
		return "Veyra-Desktop-" + v + ".exe"
	case "linux-arm64":
		return "Veyra-Linux-" + v + "-arm64.AppImage"
	case "linux":
		return "Veyra-Linux-" + v + ".AppImage"
	case "ios":
		return "Veyra-iOS-" + v + ".ipa"
	default:
		return "Veyra-" + v + ".apk"
	}
}

// updMatchesChannel 判断资产名是否属于某渠道（含 tv/legacy/pad/arm64 互斥规则）。
func updMatchesChannel(ch, name string) bool {
	v := strings.ToLower(name)
	switch ch {
	case "desktop":
		return strings.HasSuffix(v, ".exe") && strings.Contains(v, "desktop")
	case "linux-arm64":
		return updArmAppRE.MatchString(name) && strings.Contains(v, "linux")
	case "linux":
		return strings.HasSuffix(v, ".appimage") && strings.Contains(v, "linux") && !updArmAppRE.MatchString(name)
	case "ios":
		return strings.HasSuffix(v, ".ipa") && strings.Contains(v, "ios")
	}
	if !strings.HasSuffix(v, ".apk") {
		return false
	}
	return updAPKMatches(ch, name)
}

// updClientMatches 是 client-download 用的匹配（linux 额外支持 deb 的 format 参数）。
func updClientMatches(ch, name, format string) bool {
	v := strings.ToLower(name)
	switch ch {
	case "desktop":
		return strings.HasSuffix(v, ".exe") && strings.Contains(v, "desktop")
	case "linux", "linux-arm64":
		if !strings.Contains(v, "linux") {
			return false
		}
		arm := updArmPkgRE.MatchString(name)
		if (ch == "linux-arm64") != arm {
			return false
		}
		if format == "deb" {
			return strings.HasSuffix(v, ".deb")
		}
		return strings.HasSuffix(v, ".appimage")
	case "ios":
		return strings.HasSuffix(v, ".ipa") && strings.Contains(v, "ios")
	}
	if !strings.HasSuffix(v, ".apk") {
		return false
	}
	return updAPKMatches(ch, name)
}

func updAPKMatches(ch, name string) bool {
	legacy := updLegacyRE.MatchString(name)
	if ch == "tvlegacy" {
		return legacy
	}
	if legacy {
		return false
	}
	pad := updPadRE.MatchString(name)
	tv := updTVRE.MatchString(name)
	if ch == "pad" {
		return pad && !tv
	}
	if pad {
		return false
	}
	return tv == (ch == "tv")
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
	if len(out) > 240 {
		out = out[:240] + "…"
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

func updLocalVersions(ch string) []updLocalVersion {
	out := []updLocalVersion{}
	entries, err := os.ReadDir(updChannelDir(ch))
	if err != nil {
		return out
	}
	for _, e := range entries {
		name := e.Name()
		m := updLocalNameRE.FindStringSubmatch(name)
		if m == nil || name != updFileName(ch, m[1]) {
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

// updFileOf 做白名单 + 路径校验，只返回确实存在的本地包。
func updFileOf(ch, name string) string {
	if !updKnownChannel(ch) || name == "" || filepath.Base(name) != name {
		return ""
	}
	if !updFileRE.MatchString(name) {
		return ""
	}
	p := filepath.Join(updChannelDir(ch), name)
	if st, err := os.Stat(p); err == nil && st.Mode().IsRegular() {
		return p
	}
	return ""
}

// ---------- GitHub 抓取 / 缓存 ----------

func updFetchLatest() (updRelease, error) {
	fr, err := curlFetch(updLatestAPI, fetchOptions{
		Timeout:  20 * time.Second,
		MaxBytes: 4 << 20,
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

func updLatestCached() (updRelease, error) {
	updCacheMu.Lock()
	if updCacheRel.TagName != "" && nowMs()-updCacheAt < 5*60*1000 {
		rel := updCacheRel
		updCacheMu.Unlock()
		return rel, nil
	}
	updCacheMu.Unlock()
	rel, err := updFetchLatest()
	if err != nil {
		return updRelease{}, err
	}
	updCacheMu.Lock()
	updCacheRel, updCacheAt = rel, nowMs()
	updCacheMu.Unlock()
	return rel, nil
}

func updGithubURL(ch, format string, rel updRelease, tag string) string {
	for i := range rel.Assets {
		a := &rel.Assets[i]
		if a.BrowserDownloadURL != "" && updClientMatches(ch, a.Name, format) {
			return a.BrowserDownloadURL
		}
	}
	if updTagRE.MatchString(tag) {
		if format == "deb" {
			return updFallbackURL
		}
		return updReleaseBase + tag + "/" + url.PathEscape(updFileName(ch, updVersionOf(tag)))
	}
	return updFallbackURL
}

func updGithubForRequest(ch, format string) string {
	rel, err := updLatestCached()
	tag := ""
	if err == nil {
		tag = rel.TagName
	}
	if tag == "" {
		updMu.RLock()
		tag = updData.Tag
		updMu.RUnlock()
	}
	return updGithubURL(ch, format, rel, tag)
}

// ---------- 下载 ----------

// updDownload 用 curl 流式把包体落到 app-update/<ch>/<file>，并通过 updProg 暴露真实进度。
func updDownload(ch, version, tag string, asset updAsset) (updChannelEntry, error) {
	empty := updChannelEntry{}
	if env("APP_UPDATE_NO_DOWNLOAD", "") == "1" {
		return empty, fmt.Errorf("下载已禁用")
	}
	dir := updChannelDir(ch)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return empty, err
	}
	name := updFileName(ch, version)
	target := filepath.Join(dir, name)
	assetName := asset.Name
	if assetName == "" {
		assetName = name
	}
	u := updReleaseBase + tag + "/" + url.PathEscape(assetName)
	tmp := target + ".part"
	_ = os.Remove(tmp)

	args := []string{"-sSL", "--fail", "--connect-timeout", "15", "--max-time", "600", "-o", tmp}
	if settingsStore != nil {
		if proxy := settingsStore.get().BackendProxy; proxy != "" {
			args = append(args, "-x", proxy)
		}
	}
	args = append(args, u)

	updMu.Lock()
	updProg = &updProgress{Channel: ch, Version: version, Total: asset.Size, Done: 0, Percent: 0}
	updMu.Unlock()

	cmd := exec.Command("curl", args...)
	done := make(chan error, 1)
	go func() { done <- cmd.Run() }()

	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	var err error
loop:
	for {
		select {
		case err = <-done:
			break loop
		case <-ticker.C:
			if st, e := os.Stat(tmp); e == nil {
				updMu.Lock()
				if updProg != nil {
					updProg.Done = st.Size()
					if asset.Size > 0 {
						updProg.Percent = int(st.Size() * 100 / asset.Size)
						if updProg.Percent > 100 {
							updProg.Percent = 100
						}
					}
				}
				updMu.Unlock()
			}
		}
	}
	if err != nil {
		_ = os.Remove(tmp)
		return empty, err
	}
	st, err := os.Stat(tmp)
	if err != nil {
		return empty, err
	}
	if st.Size() < 100000 {
		_ = os.Remove(tmp)
		return empty, fmt.Errorf("%s 包体过小（%d 字节）", ch, st.Size())
	}
	if asset.Size > 0 && st.Size() != asset.Size {
		_ = os.Remove(tmp)
		return empty, fmt.Errorf("%s 大小不符（%d != %d）", ch, st.Size(), asset.Size)
	}
	if want := updDigest(asset.Digest); want != "" {
		if got := updFileSHA256(tmp); got != "" && got != want {
			_ = os.Remove(tmp)
			return empty, fmt.Errorf("%s sha256 校验失败", ch)
		}
	}
	if err := os.Rename(tmp, target); err != nil {
		return empty, err
	}
	return updChannelEntry{File: name, Size: st.Size(), Sha256: updFileSHA256(target)}, nil
}

// ---------- 轮询 ----------

func updLoadManifest() {
	var m updManifest
	if readJSON(updManifestPath(), &m) {
		if m.Channels == nil {
			m.Channels = map[string]updChannelEntry{}
		}
		updData = m
	}
}

func updSaveManifestLocked() {
	_ = writeJSONAtomic(updManifestPath(), &updData)
}

func updStartPoll(focus string) bool {
	updMu.Lock()
	if updPolling {
		updMu.Unlock()
		return false
	}
	updPolling = true
	updFocus = focus
	updMu.Unlock()
	go updRunPoll(focus)
	return true
}

func updRunPoll(focus string) {
	defer func() {
		updMu.Lock()
		updPolling = false
		updFocus = ""
		updProg = nil
		updMu.Unlock()
	}()

	any := false
	for _, ch := range updChannels {
		if updEnabled(ch) {
			any = true
			break
		}
	}
	if !any {
		return
	}
	rel, err := updFetchLatest()
	if err != nil {
		log.Printf("[update] 检查失败: %v", err)
		return
	}
	version := updVersionOf(rel.TagName)
	notes := updNotes(rel.Body)

	updMu.Lock()
	prev := updData.Version
	if prev != "" && updCompare(version, prev) < 0 {
		updMu.Unlock()
		log.Printf("[update] 忽略旧版本 %s（当前 %s）", version, prev)
		return
	}
	if prev == "" || updCompare(version, prev) > 0 {
		updData = updManifest{Version: version, Tag: rel.TagName, Notes: notes, FetchedAt: nowMs(), Channels: map[string]updChannelEntry{}}
	} else {
		updData.Tag = rel.TagName
		updData.Notes = notes
		updData.FetchedAt = nowMs()
		if updData.Channels == nil {
			updData.Channels = map[string]updChannelEntry{}
		}
	}
	updMu.Unlock()

	order := append([]string{}, updChannels...)
	if updKnownChannel(focus) {
		order = append([]string{focus}, updChannels...)
		seen := map[string]bool{focus: true}
		filtered := order[:0]
		for _, ch := range order {
			if !seen[ch] {
				filtered = append(filtered, ch)
				seen[ch] = true
			}
		}
		order = filtered
	}

	for _, ch := range order {
		if !updEnabled(ch) {
			continue
		}
		asset := updPickAsset(ch, version, rel.Assets)
		if asset == nil {
			continue
		}
		entry := updChannelEntry{
			File:   updFileName(ch, version),
			Size:   asset.Size,
			Sha256: updDigest(asset.Digest),
		}
		// 用户手动投递到目录里的包，直接登记，不重复下载。
		found := false
		for _, lv := range updLocalVersions(ch) {
			if lv.Version == version {
				entry = updChannelEntry{File: lv.File, Size: lv.Size, Sha256: updFileSHA256(filepath.Join(updChannelDir(ch), lv.File))}
				found = true
				break
			}
		}
		if found {
			updMu.Lock()
			updData.Channels[ch] = entry
			updMu.Unlock()
			continue
		}
		// 只拉必需包（mobile/tv），其余渠道仅登记元数据，缺包时按 preparing/current 回退。
		if updIsRequired(ch) {
			if got, e := updDownload(ch, version, rel.TagName, *asset); e == nil {
				entry = got
			} else {
				log.Printf("[update] %s 拉取失败: %v", ch, e)
			}
		}
		updMu.Lock()
		updData.Channels[ch] = entry
		updMu.Unlock()
	}

	updMu.Lock()
	updData.FetchedAt = nowMs()
	updSaveManifestLocked()
	updMu.Unlock()
	log.Printf("[update] 当前最新版本 %s", version)
}

func initAppUpdater() {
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
	go func() {
		if first > 0 {
			time.Sleep(time.Duration(first) * time.Millisecond)
		}
		updStartPoll("all")
		t := time.NewTicker(time.Duration(period) * time.Millisecond)
		defer t.Stop()
		for range t.C {
			updStartPoll("all")
		}
	}()
}

// ---------- 状态 / 快照 ----------

func updStatus(channel, currentVersion string) map[string]any {
	current := updVersionOf(currentVersion)
	if !updEnabled(channel) {
		return map[string]any{"status": "disabled", "version": current}
	}
	updMu.RLock()
	data := updData
	updMu.RUnlock()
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
		if lv := updFirstLocal(channel); lv != nil {
			if current == "" || updCompare(lv.Version, current) > 0 {
				return available(lv.Version, lv.File, lv.Size, "", "")
			}
			return map[string]any{"status": "current", "version": current}
		}
		return map[string]any{"status": "none"}
	}
	if current != "" && updCompare(data.Version, current) <= 0 {
		return map[string]any{"status": "current", "version": current}
	}

	entry := data.Channels[channel]
	if entry.File != "" {
		if st, err := os.Stat(filepath.Join(updChannelDir(channel), entry.File)); err == nil && st.Size() > 0 {
			size := entry.Size
			if size <= 0 {
				size = st.Size()
			}
			return available(data.Version, entry.File, size, entry.Sha256, data.Notes)
		}
	}
	// 清单登记的文件还没落盘：看看目录里是不是已有这一版的手动包。
	for _, lv := range updLocalVersions(channel) {
		if lv.Version == data.Version {
			return available(data.Version, lv.File, lv.Size, "", data.Notes)
		}
	}
	if !updIsRequired(channel) {
		if lv := updFirstLocal(channel); lv != nil && (current == "" || updCompare(lv.Version, current) > 0) {
			return available(lv.Version, lv.File, lv.Size, "", "")
		}
		v := current
		if v == "" {
			if lv := updFirstLocal(channel); lv != nil {
				v = lv.Version
			}
			if v == "" {
				v = data.Version
			}
		}
		return map[string]any{"status": "current", "version": v}
	}
	return map[string]any{"status": "preparing", "version": data.Version}
}

func updProgressMap(p *updProgress) any {
	if p == nil {
		return nil
	}
	return map[string]any{
		"channel": p.Channel, "version": p.Version,
		"total": p.Total, "done": p.Done, "percent": p.Percent,
	}
}

func updWakeMap(w *updWake) any {
	if w == nil {
		return nil
	}
	return map[string]any{"tag": w.Tag, "version": w.Version, "at": w.At}
}

func updSnapshot() map[string]any {
	updMu.RLock()
	data := updData
	polling := updPolling
	prog := updProg
	focus := updFocus
	wake := updWakeData
	updMu.RUnlock()

	channels := map[string]any{}
	for _, ch := range updChannels {
		entry := data.Channels[ch]
		enabled := updEnabled(ch)
		ready := false
		if enabled && entry.File != "" {
			if st, err := os.Stat(filepath.Join(updChannelDir(ch), entry.File)); err == nil && st.Size() > 0 {
				ready = true
			}
		}
		ver := ""
		if ready {
			ver = data.Version
		}
		channels[ch] = map[string]any{
			"enabled": enabled, "ready": ready, "file": entry.File,
			"version": ver, "size": entry.Size,
		}
	}
	var version any
	if data.Version != "" {
		version = data.Version
	}
	return map[string]any{
		"version": version, "notes": data.Notes, "checkedAt": data.FetchedAt,
		"channels": channels, "polling": polling, "focus": focus,
		"progress": updProgressMap(prog), "wake": updWakeMap(wake),
	}
}

func updateProgressSnapshot() any {
	updMu.RLock()
	p := updProg
	updMu.RUnlock()
	return updProgressMap(p)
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
		rel, _ := updLatestCached()
		tag := rel.TagName
		if tag == "" {
			updMu.RLock()
			tag = updData.Tag
			updMu.RUnlock()
		}
		for _, ch := range disabled {
			github[ch] = updGithubURL(ch, "", rel, tag)
			if ch == "linux" || ch == "linux-arm64" {
				github[ch+":deb"] = updGithubURL(ch, "deb", rel, tag)
				github[ch+":appimage"] = updGithubURL(ch, "appimage", rel, tag)
			}
		}
	}
	jsonOK(c, map[string]any{"channels": channels, "github": github})
}

func handleAppUpdate(c *Ctx) {
	channel := c.query("channel")
	if channel != "tv" {
		channel = "mobile"
	}
	current := strings.TrimSpace(c.query("current"))
	if !updEnabled(channel) {
		jsonOK(c, map[string]any{"status": "disabled", "version": updVersionOf(current)})
		return
	}
	jsonOK(c, updStatus(channel, current))
}

func handleAppLatest(c *Ctx) {
	platform := c.query("platform")
	switch platform {
	case "desktop", "linux", "linux-arm64", "ios", "tv":
	default:
		platform = "mobile"
	}
	current := strings.TrimSpace(c.query("current"))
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

func handleUpdateCheck(c *Ctx) {
	raw := strings.ToLower(c.query("channel"))
	channel := "all"
	if updKnownChannel(raw) {
		channel = raw
	} else if raw == "mobile" {
		channel = "mobile"
	}
	if channel != "all" && !updEnabled(channel) {
		jsonOK(c, map[string]any{"ok": true, "channel": channel, "started": false, "disabled": true, "snapshot": updSnapshot()})
		return
	}
	started := updStartPoll(channel)
	jsonOK(c, map[string]any{"ok": true, "channel": channel, "started": started, "snapshot": updSnapshot()})
}

func handleUpdateProgress(c *Ctx) {
	jsonOK(c, mergeOK(updSnapshot()))
}

func mergeOK(m map[string]any) map[string]any {
	out := map[string]any{"ok": true}
	for k, v := range m {
		out[k] = v
	}
	return out
}

func handleAppDownload(c *Ctx) {
	ch := c.param("channel")
	file := c.param("file")
	if !updEnabled(ch) {
		redirect(c, updGithubForRequest(ch, ""))
		return
	}
	p := updFileOf(ch, file)
	if p == "" {
		if updKnownChannel(ch) && updFileRE.MatchString(file) {
			// 白名单内但本地还没拉到：回退 GitHub 资产。
			redirect(c, updGithubForRequest(ch, ""))
			return
		}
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
		target = updFallbackURL
	}
	c.W.Header().Set("Location", target)
	c.W.WriteHeader(http.StatusFound)
}

func handleUpdateAPK(c *Ctx) {
	channel := c.query("channel")
	if channel != "tv" {
		channel = "mobile"
	}
	updMu.RLock()
	entry := updData.Channels[channel]
	tag := updData.Tag
	updMu.RUnlock()
	if entry.File != "" {
		if p := updFileOf(channel, entry.File); p != "" {
			c.W.Header().Set("Content-Type", "application/vnd.android.package-archive")
			c.W.Header().Set("Content-Disposition", `attachment; filename="`+entry.File+`"`)
			c.W.Header().Set("X-Apk-Version", tag)
			f, err := os.Open(p)
			if err == nil {
				defer f.Close()
				if st, e := f.Stat(); e == nil {
					http.ServeContent(c.W, c.R, entry.File, st.ModTime(), f)
					return
				}
			}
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
	redirect(c, asset.BrowserDownloadURL)
}

func handleClientDownload(c *Ctx) {
	ch := c.param("channel")
	if !updKnownChannel(ch) {
		writeJSON(c.W, http.StatusNotFound, map[string]any{"error": "客户端不存在"})
		return
	}
	format := ""
	if (ch == "linux" || ch == "linux-arm64") && c.query("format") == "deb" {
		format = "deb"
	}
	if !updEnabled(ch) {
		redirect(c, updGithubForRequest(ch, format))
		return
	}

	// ① 优先本地清单里的包（大小要合理，避免误发错误页）。
	if format == "" {
		updMu.RLock()
		entry := updData.Channels[ch]
		updMu.RUnlock()
		if entry.File != "" && filepath.Base(entry.File) == entry.File {
			p := filepath.Join(updChannelDir(ch), entry.File)
			if st, err := os.Stat(p); err == nil && st.Size() > 100000 {
				c.W.Header().Set("Content-Type", updClientContentType(ch, entry.File))
				c.W.Header().Set("Content-Disposition", `attachment; filename="`+entry.File+`"`)
				c.W.Header().Set("Cache-Control", "no-cache")
				f, err := os.Open(p)
				if err == nil {
					defer f.Close()
					http.ServeContent(c.W, c.R, entry.File, st.ModTime(), f)
					return
				}
			}
		}
	}

	// ② 本地没有：302 到 GitHub 最新发布的对应资产。
	rel, err := updLatestCached()
	if err == nil {
		for i := range rel.Assets {
			a := &rel.Assets[i]
			if a.BrowserDownloadURL != "" && updClientMatches(ch, a.Name, format) {
				redirect(c, a.BrowserDownloadURL)
				return
			}
		}
	}
	redirect(c, updFallbackURL)
}

func updClientContentType(ch, name string) string {
	if ch == "desktop" || strings.HasSuffix(strings.ToLower(name), ".exe") {
		return "application/vnd.microsoft.portable-executable"
	}
	if strings.HasSuffix(strings.ToLower(name), ".deb") {
		return "application/vnd.debian.binary-package"
	}
	if ch == "linux" || ch == "linux-arm64" {
		return "application/x-executable"
	}
	if ch == "ios" {
		return "application/octet-stream"
	}
	return "application/vnd.android.package-archive"
}

// ---------- GitHub Webhook ----------

func updVerifySignature(secret string, raw []byte, header string) bool {
	if header == "" {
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
	if secret := cfg.WebhookSecret; secret != "" {
		if !updVerifySignature(secret, raw, c.R.Header.Get("x-hub-signature-256")) {
			writeJSON(c.W, http.StatusUnauthorized, map[string]any{"error": "签名不对"})
			return
		}
	}
	var payload struct {
		Action  string `json:"action"`
		Release struct {
			TagName string     `json:"tag_name"`
			Body    string     `json:"body"`
			Assets  []updAsset `json:"assets"`
		} `json:"release"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		writeJSON(c.W, http.StatusAccepted, map[string]any{"ok": false, "ignored": "bad payload"})
		return
	}
	rel := payload.Release
	accepted := false
	if (payload.Action == "published" || payload.Action == "released") && updTagRE.MatchString(rel.TagName) {
		updMu.Lock()
		updWakeData = &updWake{
			Tag: rel.TagName, Version: updVersionOf(rel.TagName),
			Notes: updNotes(rel.Body), Assets: rel.Assets, At: nowMs(),
		}
		updMu.Unlock()
		updStartPoll("all")
		accepted = true
	}
	writeJSON(c.W, http.StatusAccepted, map[string]any{"ok": accepted, "ignored": payload.Action})
}
