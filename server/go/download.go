package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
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

// 下载模块：任务 CRUD、异步下载/解密/合并、本地导入、下发到设备或存储。
// 务实实现：每集串行下载，合并只做 ffmpeg -c copy（不做逐集转码兜底，见 mergeAsync 注释）。

var (
	dlCtrlMu       sync.Mutex
	runningTasks   = map[string]bool{}
	retryRequested = map[string]bool{}

	sanitizeRE = regexp.MustCompile(`[\\/:*?"<>|\r\n\t]`)
	spaceRE    = regexp.MustCompile(`\s+`)
	hexKeyRE   = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)
	epFileRE   = regexp.MustCompile(`^第\d+集(?:_\d+)?\.mp4$`)

	localEpPatterns = []*regexp.Regexp{
		regexp.MustCompile(`第\s*(\d+)\s*集`),
		regexp.MustCompile(`[Ss]\d{1,2}[Ee](\d{1,4})`),
		regexp.MustCompile(`(?:^|[\s_.\-])(\d{1,4})(?:[\s_.\-]|$)`),
	}
	videoExts = []string{".mp4", ".m4v", ".mkv", ".ts", ".mov"}
)

type localImportResult struct {
	Scanned  int
	Imported int
	Titles   []string
}

func registerDownloadRoutes(r *router) {
	r.POST("/api/download/tasks", handleCreateDownloadTask)
	r.GET("/api/download/tasks", handleListDownloadTasks)
	r.GET("/api/download/tasks/:id", handleGetDownloadTask)
	r.DELETE("/api/download/tasks/:id", handleDeleteDownloadTask)
	r.GET("/api/download/tasks/:id/episodes", handleTaskEpisodes)
	r.GET("/api/download/files/:id/:index", handleDownloadFile)
	r.POST("/api/download/merge", handleMergeDownload)
	r.POST("/api/download/import-local", handleImportLocal)
	r.POST("/api/download/retry-failed", handleRetryFailed)
	r.POST("/api/download/dispatch", handleDispatch)
	r.POST("/api/admin/download/dispatch", handleAdminDispatch)
}

// ---------- 启动 ----------

func initDownloader() {
	if downloadsStore != nil {
		// 重启后未结束的任务无法恢复运行状态，标记失败，用户可重试失败集或重新合并。
		_ = downloadsStore.update(func(d *downloadsData) error {
			if d.Tasks == nil {
				d.Tasks = map[string]*downloadTask{}
			}
			for _, t := range d.Tasks {
				if t.Status == "downloading" || t.Status == "merging" || t.Status == "queued" {
					t.Status = "failed"
					t.Error = "服务重启，任务中断"
					t.Progress.Phase = "failed"
					t.Progress.Detail = "服务重启，可重试失败集或重新合并"
				}
				if t.Episodes == nil {
					t.Episodes = []*episodeItem{}
				}
				if t.FailedEpisodes == nil {
					t.FailedEpisodes = []failedEpisode{}
				}
			}
			return nil
		})
	}
	// 上传监视器（每 5 秒扫一次已完成且待上传的任务），实现在 storage.go。
	startUploadMonitor()
	// 本地合并目录定时扫描：用户把剧集文件夹丢进 <DownloadDir>/本地合并 后自动建任务。
	go func() {
		tick := time.NewTicker(60 * time.Second)
		defer tick.Stop()
		for range tick.C {
			importLocalVideos()
		}
	}()
}

// ---------- 工具 ----------

func sanitizeName(name string) string {
	s := sanitizeRE.ReplaceAllString(name, "_")
	s = spaceRE.ReplaceAllString(s, " ")
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) > 80 {
		s = string(r[:80])
	}
	if s == "" {
		return "未命名"
	}
	return s
}

func epName(i int) string    { return fmt.Sprintf("第%02d集.mp4", i) }
func epEncName(i int) string { return fmt.Sprintf("第%02d集.enc", i) }

func taskDir(t *downloadTask) string {
	if t != nil && t.LocalImport && t.LocalDir != "" {
		return t.LocalDir
	}
	title := "未命名"
	if t != nil {
		title = sanitizeName(t.Title)
	}
	return filepath.Join(cfg.DownloadDir, title)
}

func doneCount(t *downloadTask) int {
	if t == nil {
		return 0
	}
	if t.Status == "done" {
		return len(t.Episodes)
	}
	n := 0
	for _, e := range t.Episodes {
		if e != nil && e.OK {
			n++
		}
	}
	return n
}

func findEp(t *downloadTask, index int) *episodeItem {
	if t == nil {
		return nil
	}
	for _, e := range t.Episodes {
		if e != nil && e.Index == index {
			return e
		}
	}
	return nil
}

func truncateStr(s string, max int) string {
	r := []rune(s)
	if max > 0 && len(r) > max {
		return string(r[:max])
	}
	return s
}

// updateTask / withTask 全部走 store 自带的锁，避免后台 goroutine 与 HTTP handler 并发改同一任务。
func updateTask(id string, fn func(*downloadTask)) bool {
	ok := false
	_ = downloadsStore.update(func(d *downloadsData) error {
		t := d.Tasks[id]
		if t == nil {
			return nil
		}
		fn(t)
		t.UpdatedAt = nowMs()
		ok = true
		return nil
	})
	return ok
}

func withTask(id string, fn func(*downloadTask)) bool {
	found := false
	downloadsStore.view(func(d *downloadsData) {
		if t := d.Tasks[id]; t != nil {
			found = true
			fn(t)
		}
	})
	return found
}

func taskSnapshot(id string) map[string]any {
	var out map[string]any
	withTask(id, func(t *downloadTask) { out = publicTask(t) })
	return out
}

func publicTask(t *downloadTask) map[string]any {
	p := t.Progress
	total := p.Total
	if total <= 0 {
		total = len(t.Episodes)
	}
	nums := make([]int, 0, len(t.Episodes))
	for _, e := range t.Episodes {
		if e != nil && e.Index > 0 {
			nums = append(nums, e.Index)
		}
	}
	failed := make([]map[string]any, 0, len(t.FailedEpisodes))
	for _, f := range t.FailedEpisodes {
		if f.Index > 0 {
			failed = append(failed, map[string]any{"index": f.Index, "error": f.Error})
		}
	}
	percent := p.Percent
	if t.Status == "done" {
		percent = 100
	}
	detail := p.Detail
	if detail == "" && t.Status == "done" {
		detail = "完成"
	}
	var upload any
	if t.Upload != nil {
		upload = t.Upload
	} else {
		upload = nil
	}
	return map[string]any{
		"id": t.ID, "source": t.Source, "title": t.Title, "seriesId": t.SeriesID,
		"status": t.Status, "cover": t.Cover, "output": t.Output, "progress": p,
		"error": t.Error, "failedEpisodes": failed,
		"createdAt": t.CreatedAt, "updatedAt": t.UpdatedAt,
		"episodeCount": len(t.Episodes), "owner": t.Owner, "episodes": nums,
		"upload": upload, "percent": percent, "detail": detail,
		"doneCount": doneCount(t), "totalCount": total,
	}
}

func canAccessTask(id string, a *actorInfo) bool {
	found := false
	withTask(id, func(t *downloadTask) {
		if a != nil && (a.IsAdmin || t.Owner == "" || t.Owner == a.Owner) {
			found = true
		}
	})
	return found
}

func requireDownloadActor(c *Ctx) *actorInfo {
	a := downloadActor(c)
	if a == nil {
		jsonErr(c, http.StatusUnauthorized, "登录已失效，请重新登录")
		return nil
	}
	return a
}

// ---------- 任务创建 ----------

func createDownloadTask(actor *actorInfo, body map[string]any, upload *uploadState) (string, error) {
	rawEps := asSlice(body["episodes"])
	if len(rawEps) == 0 {
		return "", fmt.Errorf("没有可下载的分集")
	}
	type epIn struct {
		index int
		url   string
		key   string
	}
	norm := make([]epIn, 0, len(rawEps))
	for _, raw := range rawEps {
		var index int
		var u, key string
		if m := asMap(raw); m != nil {
			index = toInt(m["index"])
			u = asString(m["url"])
			key = asString(m["key"])
		} else {
			index = toInt(raw)
		}
		if index <= 0 {
			return "", fmt.Errorf("分集集号无效: %d", index)
		}
		if u != "" && !strings.HasPrefix(u, "http://") && !strings.HasPrefix(u, "https://") {
			return "", fmt.Errorf("分集播放地址无效")
		}
		if key != "" && !hexKeyRE.MatchString(key) {
			return "", fmt.Errorf("分集内容密钥无效")
		}
		norm = append(norm, epIn{index: index, url: u, key: key})
	}
	// 按真实集号去重升序：合并顺序必须与集号一致，同一集重复提交只下一次。
	seen := map[int]bool{}
	uniq := norm[:0]
	for _, e := range norm {
		if !seen[e.index] {
			seen[e.index] = true
			uniq = append(uniq, e)
		}
	}
	sort.Slice(uniq, func(i, j int) bool { return uniq[i].index < uniq[j].index })

	source := "hongguo"
	if asString(body["source"]) == "huangguo" {
		source = "huangguo"
	}
	owner := actor.Owner
	if actor.IsAdmin {
		asUser := asString(body["userId"])
		if asUser == "" {
			asUser = asString(body["owner"])
		}
		if asUser != "" {
			usersStore.view(func(m *map[string]*userRecord) {
				if (*m)[asUser] != nil {
					owner = asUser
				}
			})
		}
	}
	eps := make([]*episodeItem, 0, len(uniq))
	for _, e := range uniq {
		eps = append(eps, &episodeItem{Index: e.index, URL: e.url, Key: e.key})
	}
	now := nowMs()
	t := &downloadTask{
		ID: randHex(8), Source: source, Title: sanitizeName(asString(body["title"])),
		SeriesID: asString(body["seriesId"]), Cover: asString(body["cover"]),
		Episodes: eps, Status: "queued", Owner: owner, Output: "",
		FailedEpisodes: []failedEpisode{},
		Progress:       taskProgress{Phase: "queued", Total: len(eps), Detail: "排队中"},
		CreatedAt:      now, UpdatedAt: now, Error: "", Upload: upload,
	}
	_ = downloadsStore.update(func(d *downloadsData) error {
		if d.Tasks == nil {
			d.Tasks = map[string]*downloadTask{}
		}
		d.Tasks[t.ID] = t
		return nil
	})
	go runDownload(t.ID)
	return t.ID, nil
}

// ---------- 异步下载 ----------

func curlDownload(target, dest string) error {
	args := []string{
		"-fL", "-sS", "--retry", "2", "--retry-delay", "1", "--max-time", "3600",
		"-A", "Mozilla/5.0", "-e", "https://hongguoduanju.com/", "-o", dest, target,
	}
	cmd := exec.Command("curl", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		_ = os.Remove(dest)
		if strings.TrimSpace(stderr.String()) != "" {
			return fmt.Errorf("%s", strings.TrimSpace(stderr.String()))
		}
		return err
	}
	return nil
}

func decryptFile(enc, out, key string) error {
	// 红果 32hex key 的密文：先下成 .enc，再用 ffmpeg 解密为 mp4。
	cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error", "-decryption_key", key, "-i", enc, "-c", "copy", out)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("解密失败: %s", msg)
	}
	return nil
}

func cleanEncFiles(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".enc") {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

func markEpisodeFailed(id string, index int, msg string) {
	msg = truncateStr(firstLine(msg), 160)
	updateTask(id, func(t *downloadTask) {
		if e := findEp(t, index); e != nil {
			e.OK = false
			e.Failed = true
			e.Error = msg
		}
		exists := false
		for _, f := range t.FailedEpisodes {
			if f.Index == index {
				exists = true
				break
			}
		}
		if !exists {
			t.FailedEpisodes = append(t.FailedEpisodes, failedEpisode{Index: index, Error: msg})
		}
		t.Progress.Detail = fmt.Sprintf("第 %d 集失败：%s", index, truncateStr(msg, 40))
	})
}

func runDownload(id string) {
	dlCtrlMu.Lock()
	if runningTasks[id] {
		dlCtrlMu.Unlock()
		return
	}
	runningTasks[id] = true
	delete(retryRequested, id)
	dlCtrlMu.Unlock()
	defer func() {
		dlCtrlMu.Lock()
		delete(runningTasks, id)
		retry := retryRequested[id]
		delete(retryRequested, id)
		dlCtrlMu.Unlock()
		if retry {
			go runDownload(id)
		}
	}()

	updateTask(id, func(t *downloadTask) {
		t.Status = "downloading"
		t.Error = ""
		t.Progress.Phase = "downloading"
		t.Progress.Detail = "准备下载"
	})

	var title, seriesID, source, dir string
	var total int
	eps := make([]episodeItem, 0)
	withTask(id, func(t *downloadTask) {
		title = t.Title
		seriesID = t.SeriesID
		source = t.Source
		dir = taskDir(t)
		total = len(t.Episodes)
		for _, e := range t.Episodes {
			if e != nil {
				eps = append(eps, *e)
			}
		}
	})
	if total <= 0 {
		updateTask(id, func(t *downloadTask) {
			t.Status = "failed"
			t.Error = "任务没有分集"
		})
		return
	}
	_ = os.MkdirAll(dir, 0o755)

	for i := range eps {
		idx := eps[i].Index
		if eps[i].OK {
			continue
		}
		// 任务可能已被删除/取消。
		active := false
		withTask(id, func(t *downloadTask) { active = t.Status == "downloading" || t.Status == "queued" })
		if !active {
			return
		}

		u := eps[i].URL
		key := eps[i].Key
		alts := append([]string(nil), eps[i].AltURLs...)

		// 红果源且未带播放地址：用 seriesId + 集号解析 episode_id，再取流。
		if u == "" && (source == "hongguo" || source == "huangguo") {
			epID := resolveEpisodeID("", seriesID, strconv.Itoa(idx), title)
			if epID != "" {
				if got, err := fetchFromHGFetch(epID, true); err == nil {
					u = asString(got["url"])
					key = asString(got["key"])
					for _, a := range asSlice(got["altUrls"]) {
						alts = append(alts, asString(a))
					}
				}
			}
		}
		if u == "" {
			markEpisodeFailed(id, idx, "无可用播放地址")
			continue
		}
		updateTask(id, func(t *downloadTask) {
			if e := findEp(t, idx); e != nil {
				e.URL = u
				e.Key = key
				e.AltURLs = alts
			}
			t.Progress.Detail = fmt.Sprintf("下载第 %d 集", idx)
		})

		useEnc := hexKeyRE.MatchString(key)
		finalPath := filepath.Join(dir, epName(idx))
		encPath := filepath.Join(dir, epEncName(idx))
		targetPath := finalPath
		if useEnc {
			targetPath = encPath
		}
		var dlErr error
		candidates := append([]string{u}, alts...)
		for _, cand := range candidates {
			if cand == "" {
				continue
			}
			if dlErr = curlDownload(cand, targetPath); dlErr == nil {
				break
			}
		}
		if dlErr != nil {
			markEpisodeFailed(id, idx, dlErr.Error())
			continue
		}
		if useEnc {
			if err := decryptFile(encPath, finalPath, key); err != nil {
				_ = os.Remove(encPath)
				markEpisodeFailed(id, idx, err.Error())
				continue
			}
			_ = os.Remove(encPath)
		}
		st, err := os.Stat(finalPath)
		if err != nil || st.Size() <= 0 {
			markEpisodeFailed(id, idx, "下载文件为空")
			continue
		}
		updateTask(id, func(t *downloadTask) {
			if e := findEp(t, idx); e != nil {
				e.OK = true
				e.Failed = false
				e.Error = ""
			}
			kept := t.FailedEpisodes[:0]
			for _, f := range t.FailedEpisodes {
				if f.Index != idx {
					kept = append(kept, f)
				}
			}
			t.FailedEpisodes = kept
			done := doneCount(t)
			t.Progress.Episode = done
			t.Progress.Percent = done * 100 / total
			t.Progress.Detail = fmt.Sprintf("已下载 %d/%d 集", done, total)
		})
	}

	cleanEncFiles(dir)
	okCount := 0
	withTask(id, func(t *downloadTask) { okCount = doneCount(t) })
	status := "ready"
	if okCount == 0 {
		status = "failed"
	}
	detail := fmt.Sprintf("已下载 %d/%d 集", okCount, total)
	if okCount < total {
		detail += fmt.Sprintf("，失败 %d 集，可重试失败集或先合并", total-okCount)
	} else {
		detail += "，待合并"
	}
	updateTask(id, func(t *downloadTask) {
		t.Status = status
		t.Progress.Phase = "ready"
		t.Progress.Percent = okCount * 100 / total
		t.Progress.Detail = detail
		if status == "failed" {
			t.Error = "全部集下载失败"
		}
	})
}

// ---------- 合并 ----------

func failMerge(id, msg string) {
	updateTask(id, func(t *downloadTask) {
		t.Status = "failed"
		t.Error = truncateStr(msg, 300)
		t.Progress.Percent = 0
		t.Progress.Detail = "合并失败，可重试"
	})
}

func mergeAsync(id string, keep bool) {
	dlCtrlMu.Lock()
	runningTasks[id] = true
	dlCtrlMu.Unlock()
	defer func() {
		dlCtrlMu.Lock()
		delete(runningTasks, id)
		dlCtrlMu.Unlock()
	}()

	var dir, out string
	indices := make([]int, 0)
	localImport := false
	withTask(id, func(t *downloadTask) {
		dir = taskDir(t)
		out = filepath.Join(dir, t.Title+".mp4")
		localImport = t.LocalImport
		for _, e := range t.Episodes {
			if e != nil && e.Index > 0 {
				indices = append(indices, e.Index)
			}
		}
	})
	files := make([]string, 0, len(indices))
	for _, idx := range indices {
		p := filepath.Join(dir, epName(idx))
		if _, err := os.Stat(p); err == nil {
			files = append(files, p)
		}
	}
	if len(files) == 0 {
		failMerge(id, "没有可合并的分集文件")
		return
	}
	listPath := filepath.Join(dir, ".merge-list.txt")
	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	for _, f := range files {
		ff := strings.ReplaceAll(filepath.ToSlash(f), "'", `'\''`)
		b.WriteString("file '" + ff + "'\n")
	}
	if err := os.WriteFile(listPath, []byte(b.String()), 0o644); err != nil {
		failMerge(id, err.Error())
		return
	}
	defer os.Remove(listPath)

	// 简化：只做 -c copy 无损拼接；原 Node 版在编码/分辨率不一致时会逐集转码再拼接，
	// 这里不做该兜底，失败会保留错误供用户查看（可再点合并重试）。
	cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", out)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		failMerge(id, msg)
		return
	}
	// 本地导入任务的原文件是用户的，无论 keep 与否都不删。
	if !keep && !localImport {
		for _, f := range files {
			_ = os.Remove(f)
		}
	}
	updateTask(id, func(t *downloadTask) {
		t.Status = "done"
		t.Output = out
		t.Error = ""
		t.Progress.Phase = "done"
		t.Progress.Percent = 100
		t.Progress.Detail = "合并完成"
	})
}

// ---------- 本地导入 ----------

func parseLocalEpisodeIndex(name string) int {
	base := name
	lower := strings.ToLower(base)
	for _, ext := range videoExts {
		if strings.HasSuffix(lower, ext) {
			base = base[:len(base)-len(ext)]
			break
		}
	}
	for _, re := range localEpPatterns {
		if m := re.FindStringSubmatch(base); len(m) > 1 {
			if n, _ := strconv.Atoi(m[1]); n > 0 {
				return n
			}
		}
	}
	return 0
}

func findLocalEpFile(dir string, index int) string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if parseLocalEpisodeIndex(e.Name()) == index {
			return filepath.Join(dir, e.Name())
		}
	}
	return ""
}

func importLocalVideos() localImportResult {
	res := localImportResult{Titles: []string{}}
	configured := os.Getenv("VEYRA_LOCAL_MERGE_DIR")
	if configured == "" {
		configured = "本地合并"
	}
	root := configured
	if !filepath.IsAbs(root) {
		root = filepath.Join(cfg.DownloadDir, configured)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return res
	}
	for _, ent := range entries {
		if !ent.IsDir() || strings.HasPrefix(ent.Name(), ".") {
			continue
		}
		dir := filepath.Join(root, ent.Name())
		title := sanitizeName(ent.Name())
		type epFile struct {
			index int
			file  string
			size  int64
		}
		files := make([]epFile, 0)
		for _, f := range readDirNames(dir) {
			if strings.HasPrefix(f, ".") {
				continue
			}
			lower := strings.ToLower(f)
			isVideo := false
			for _, ext := range videoExts {
				if strings.HasSuffix(lower, ext) {
					isVideo = true
					break
				}
			}
			if !isVideo {
				continue
			}
			base := f[:len(f)-len(filepath.Ext(f))]
			if base == title {
				continue // 跳过合并产物
			}
			idx := parseLocalEpisodeIndex(f)
			if idx <= 0 {
				continue
			}
			full := filepath.Join(dir, f)
			st, err := os.Stat(full)
			if err != nil || st.Size() <= 0 {
				continue
			}
			res.Scanned++
			replaced := false
			for i := range files {
				if files[i].index == idx {
					if st.Size() > files[i].size {
						files[i] = epFile{index: idx, file: full, size: st.Size()}
					}
					replaced = true
					break
				}
			}
			if !replaced {
				files = append(files, epFile{index: idx, file: full, size: st.Size()})
			}
		}
		if len(files) == 0 {
			continue
		}
		sort.Slice(files, func(i, j int) bool { return files[i].index < files[j].index })

		sum := sha256.Sum256([]byte(dir))
		id := "localdir_" + hex.EncodeToString(sum[:])[:16]
		now := nowMs()
		eps := make([]*episodeItem, 0, len(files))
		for _, f := range files {
			eps = append(eps, &episodeItem{Index: f.index, OK: true})
		}
		existed := false
		downloadsStore.view(func(d *downloadsData) {
			if old := d.Tasks[id]; old != nil {
				existed = true
			}
		})
		if existed {
			// 重扫只刷新文件清单，绝不覆盖正在合并/已完成的运行时状态。
			updateTask(id, func(t *downloadTask) {
				t.Episodes = eps
				t.Title = title
				if t.Status == "done" && t.Output != "" {
					if _, err := os.Stat(t.Output); err != nil {
						t.Status = "ready"
						t.Output = ""
						t.Progress = taskProgress{Phase: "ready", Episode: len(eps), Total: len(eps), Percent: 100, Detail: fmt.Sprintf("本地 %d 集，可就地合并", len(eps))}
					}
				}
			})
			continue
		}
		out := ""
		candidate := filepath.Join(dir, title+".mp4")
		if _, err := os.Stat(candidate); err == nil {
			out = candidate
		}
		t := &downloadTask{
			ID: id, Source: "", Title: title, SeriesID: "", Cover: "",
			Episodes: eps, Status: "ready", Owner: "", Output: out,
			FailedEpisodes: []failedEpisode{},
			Progress: taskProgress{Phase: "ready", Episode: len(eps), Total: len(eps), Percent: 100,
				Detail: fmt.Sprintf("本地 %d 集，可就地合并", len(eps))},
			CreatedAt: now, UpdatedAt: now, Error: "",
			LocalImport: true, LocalDir: dir,
		}
		_ = downloadsStore.update(func(d *downloadsData) error {
			if d.Tasks == nil {
				d.Tasks = map[string]*downloadTask{}
			}
			d.Tasks[id] = t
			return nil
		})
		res.Imported++
		res.Titles = append(res.Titles, title)
	}
	return res
}

func readDirNames(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// ---------- 下发 ----------

func pickDownloadDevice(userID, deviceID string) (*deviceRecord, error) {
	var found *deviceRecord
	devicesStore.view(func(d *devicesData) {
		if dev := d.Devices[deviceID]; dev != nil && (dev.UserID == userID || userID == "") {
			cp := *dev
			found = &cp
		}
	})
	if found == nil {
		return nil, fmt.Errorf("设备不在这个账号下，重新登录一下")
	}
	if found.Platform == "tv" {
		return nil, fmt.Errorf("电视端不承担下载，请选择手机、电脑或服务器")
	}
	return found, nil
}

func createCommandInDevices(userID, deviceID, username string, payload map[string]any, typ string) (*commandRecord, error) {
	var cmd *commandRecord
	err := devicesStore.update(func(d *devicesData) error {
		c, err := createCommand(d, deviceID, userID, username, payload, typ)
		if err != nil {
			return err
		}
		cp := *c
		cmd = &cp
		return nil
	})
	if err != nil {
		return nil, err
	}
	return cmd, nil
}

func dispatchDownload(actor *actorInfo, body map[string]any) (map[string]any, error) {
	target := asMap(body["target"])
	kind := "nas"
	if target != nil {
		if k := asString(target["kind"]); k != "" {
			kind = k
		}
	}
	userID := actor.UserID
	if userID == "" {
		userID = asString(body["userId"])
	}
	if userID == "" {
		return nil, fmt.Errorf("缺少账号信息")
	}
	title := truncateStr(asString(body["title"]), 120)
	seriesID := asString(body["seriesId"])
	if seriesID == "" {
		seriesID = asString(body["id"])
	}
	cover := truncateStr(asString(body["cover"]), 500)
	source := "hongguo"
	if asString(body["source"]) == "huangguo" {
		source = "huangguo"
	}
	if seriesID == "" {
		return nil, fmt.Errorf("缺少剧集 id")
	}
	seen := map[int]bool{}
	eps := make([]int, 0)
	for _, v := range asSlice(body["episodes"]) {
		n := toInt(v)
		if n > 0 && n <= 999 && !seen[n] {
			seen[n] = true
			eps = append(eps, n)
		}
	}
	if len(eps) == 0 {
		return nil, fmt.Errorf("请至少选择 1 集")
	}
	if len(eps) > 500 {
		return nil, fmt.Errorf("单次最多 500 集")
	}
	sort.Ints(eps)
	epsAny := make([]any, len(eps))
	for i, n := range eps {
		epsAny[i] = n
	}
	payload := map[string]any{"source": source, "title": title, "seriesId": seriesID, "cover": cover, "episodes": epsAny}

	switch kind {
	case "device":
		deviceID := asString(target["deviceId"])
		dev, err := pickDownloadDevice(userID, deviceID)
		if err != nil {
			return nil, err
		}
		cmd, err := createCommandInDevices(userID, deviceID, dev.Username, payload, "download")
		if err != nil {
			return nil, err
		}
		msg := "已推送到 " + dev.Name + "，马上开始下载"
		if nowMs()-dev.LastSeen >= onlineMS {
			msg = dev.Name + " 当前离线，上线后自动开始"
		}
		return map[string]any{"ok": true, "mode": "device", "commandId": cmd.ID, "device": dev.Name, "message": msg}, nil

	case "storage":
		rec, aux := findStorage(asString(target["storageId"]), userID)
		if rec == nil {
			return nil, fmt.Errorf("存储不存在或已被删除")
		}
		if rec.Type == "webdav" {
			upload := &uploadState{StorageID: rec.ID, StorageName: rec.Name, UserID: userID, Status: "pending"}
			id, err := createDownloadTask(actor, payload, upload)
			if err != nil {
				return nil, err
			}
			return map[string]any{"ok": true, "mode": "nas-upload", "task": taskSnapshot(id),
				"storage": rec.Name, "message": "下载完成后自动传到 " + rec.Name}, nil
		}
		if aux.DeviceID == "" {
			return nil, fmt.Errorf("%s 需要由一台在线设备中转：请在手机或电脑上添加这条存储", strings.ToUpper(rec.Type))
		}
		dev, err := pickDownloadDevice(userID, aux.DeviceID)
		if err != nil {
			return nil, err
		}
		relay := map[string]any{
			"source": source, "title": title, "seriesId": seriesID, "cover": cover,
			"episodes": epsAny, "remote": remotePayload(rec, aux), "remoteName": rec.Name,
		}
		cmd, err := createCommandInDevices(userID, aux.DeviceID, dev.Username, relay, "download")
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "mode": "relay", "commandId": cmd.ID, "device": dev.Name,
			"message": "由 " + dev.Name + " 下载并传到 " + rec.Name}, nil

	default:
		id, err := createDownloadTask(actor, payload, nil)
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "mode": "nas", "task": taskSnapshot(id)}, nil
	}
}

// ---------- HTTP handlers ----------

func handleCreateDownloadTask(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, http.StatusBadRequest, "参数错误")
		return
	}
	id, err := createDownloadTask(actor, body, nil)
	if err != nil {
		jsonErr(c, http.StatusBadRequest, err.Error())
		return
	}
	jsonOK(c, map[string]any{"task": taskSnapshot(id)})
}

func handleListDownloadTasks(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	items := make([]map[string]any, 0)
	type pair struct {
		at   int64
		task *downloadTask
	}
	pairs := make([]pair, 0)
	downloadsStore.view(func(d *downloadsData) {
		for _, t := range d.Tasks {
			if actor.IsAdmin || t.Owner == "" || t.Owner == actor.Owner {
				cp := *t
				pairs = append(pairs, pair{at: t.CreatedAt, task: &cp})
			}
		}
	})
	sort.Slice(pairs, func(i, j int) bool { return pairs[i].at > pairs[j].at })
	for _, p := range pairs {
		items = append(items, publicTask(p.task))
	}
	jsonOK(c, map[string]any{"tasks": items})
}

func handleGetDownloadTask(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	id := c.param("id")
	if !canAccessTask(id, actor) {
		jsonErr(c, http.StatusNotFound, "任务不存在")
		return
	}
	jsonOK(c, map[string]any{"task": taskSnapshot(id)})
}

func handleDeleteDownloadTask(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	id := c.param("id")
	if !canAccessTask(id, actor) {
		jsonErr(c, http.StatusNotFound, "任务不存在")
		return
	}
	var dir, output string
	var local bool
	withTask(id, func(t *downloadTask) { dir = taskDir(t); output = t.Output; local = t.LocalImport })
	_ = downloadsStore.update(func(d *downloadsData) error { delete(d.Tasks, id); return nil })
	if !local && dir != "" {
		_ = os.RemoveAll(dir)
	}
	if output != "" {
		_ = os.Remove(output)
	}
	jsonOK(c, map[string]any{"ok": true})
}

func handleTaskEpisodes(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	id := c.param("id")
	if !canAccessTask(id, actor) {
		jsonErr(c, http.StatusNotFound, "任务不存在")
		return
	}
	eps := make([]map[string]any, 0)
	taskID, title := "", ""
	withTask(id, func(t *downloadTask) {
		taskID = t.ID
		title = t.Title
		dir := taskDir(t)
		for _, e := range t.Episodes {
			if e == nil || e.Index <= 0 {
				continue
			}
			name := epName(e.Index)
			p := filepath.Join(dir, name)
			exists := false
			var size int64
			if st, err := os.Stat(p); err == nil {
				exists = true
				size = st.Size()
			}
			if !exists && t.LocalImport && t.LocalDir != "" {
				if hit := findLocalEpFile(t.LocalDir, e.Index); hit != "" {
					if st, err := os.Stat(hit); err == nil {
						exists = true
						size = st.Size()
						name = filepath.Base(hit)
					}
				}
			}
			eps = append(eps, map[string]any{
				"index": e.Index, "name": name, "exists": exists, "size": size, "done": e.OK,
			})
		}
	})
	jsonOK(c, map[string]any{"taskId": taskID, "title": title, "episodes": eps})
}

func handleDownloadFile(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	id := c.param("id")
	if !canAccessTask(id, actor) {
		jsonErr(c, http.StatusNotFound, "任务不存在")
		return
	}
	idx, err := strconv.Atoi(c.param("index"))
	if err != nil || idx < 0 {
		jsonErr(c, http.StatusBadRequest, "集数非法")
		return
	}
	var tCopy downloadTask
	withTask(id, func(t *downloadTask) { tCopy = *t })

	if idx == 0 {
		if tCopy.Output != "" {
			if _, err := os.Stat(tCopy.Output); err == nil {
				http.ServeFile(c.W, c.R, tCopy.Output)
				return
			}
		}
		dir := taskDir(&tCopy)
		for _, name := range readDirNames(dir) {
			if strings.HasSuffix(name, ".mp4") && !epFileRE.MatchString(name) {
				http.ServeFile(c.W, c.R, filepath.Join(dir, name))
				return
			}
		}
		jsonErr(c, http.StatusNotFound, "合并产物不存在")
		return
	}

	nums := make([]int, 0, len(tCopy.Episodes))
	for _, e := range tCopy.Episodes {
		if e != nil && e.Index > 0 {
			nums = append(nums, e.Index)
		}
	}
	epNo := idx
	if !containsInt(nums, idx) {
		if idx >= 1 && idx <= len(nums) {
			epNo = nums[idx-1]
		} else {
			jsonErr(c, http.StatusBadRequest, "集数非法")
			return
		}
	}
	p := filepath.Join(taskDir(&tCopy), epName(epNo))
	if _, err := os.Stat(p); err != nil {
		if tCopy.LocalImport && tCopy.LocalDir != "" {
			if hit := findLocalEpFile(tCopy.LocalDir, epNo); hit != "" {
				p = hit
			}
		}
	}
	if _, err := os.Stat(p); err != nil {
		jsonErr(c, http.StatusNotFound, fmt.Sprintf("第 %d 集文件不存在", epNo))
		return
	}
	http.ServeFile(c.W, c.R, p)
}

func containsInt(arr []int, v int) bool {
	for _, x := range arr {
		if x == v {
			return true
		}
	}
	return false
}

func handleMergeDownload(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, http.StatusBadRequest, "参数错误")
		return
	}
	id := asString(body["id"])
	if !canAccessTask(id, actor) {
		jsonErr(c, http.StatusNotFound, "任务不存在")
		return
	}
	status := ""
	withTask(id, func(t *downloadTask) { status = t.Status })
	if status != "ready" && status != "failed" {
		jsonErr(c, http.StatusBadRequest, "当前状态不可合并（需先完成下载）")
		return
	}
	keep := true
	if v, ok := body["keepEpisodes"]; ok {
		if b, ok := v.(bool); ok {
			keep = b
		}
	}
	updateTask(id, func(t *downloadTask) {
		t.Status = "merging"
		t.Error = ""
		t.Progress.Phase = "merging"
		t.Progress.Percent = 0
		t.Progress.Detail = "开始合并"
	})
	go mergeAsync(id, keep)
	jsonOK(c, map[string]any{"task": taskSnapshot(id)})
}

func handleImportLocal(c *Ctx) {
	if requireDownloadActor(c) == nil {
		return
	}
	res := importLocalVideos()
	jsonOK(c, map[string]any{"ok": true, "scanned": res.Scanned, "imported": res.Imported, "titles": res.Titles})
}

func handleRetryFailed(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, http.StatusBadRequest, "参数错误")
		return
	}
	id := asString(body["id"])
	if !canAccessTask(id, actor) {
		jsonErr(c, http.StatusNotFound, "任务不存在")
		return
	}
	var status string
	var failedCount int
	withTask(id, func(t *downloadTask) { status = t.Status; failedCount = len(t.FailedEpisodes) })
	if status == "downloading" {
		dlCtrlMu.Lock()
		retryRequested[id] = true
		dlCtrlMu.Unlock()
		updateTask(id, func(t *downloadTask) { t.Progress.Detail = "正在停止当前下载，随后只重试失败集…" })
		jsonOK(c, map[string]any{"task": taskSnapshot(id)})
		return
	}
	if status != "ready" && status != "failed" {
		jsonErr(c, http.StatusBadRequest, "当前状态不可重试失败集")
		return
	}
	if failedCount == 0 {
		jsonErr(c, http.StatusBadRequest, "没有失败分集")
		return
	}
	updateTask(id, func(t *downloadTask) {
		failed := map[int]bool{}
		for _, f := range t.FailedEpisodes {
			if f.Index > 0 {
				failed[f.Index] = true
			}
		}
		t.FailedEpisodes = []failedEpisode{}
		t.Error = ""
		for _, e := range t.Episodes {
			if e != nil && failed[e.Index] {
				e.OK = false
				e.Failed = false
				e.Error = ""
			}
		}
		t.Status = "queued"
		t.Progress = taskProgress{Phase: "queued", Episode: doneCount(t), Total: len(t.Episodes), Detail: "排队重试失败集"}
	})
	go runDownload(id)
	jsonOK(c, map[string]any{"task": taskSnapshot(id)})
}

func handleDispatch(c *Ctx) {
	actor := requireDownloadActor(c)
	if actor == nil {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, http.StatusBadRequest, "参数错误")
		return
	}
	result, err := dispatchDownload(actor, body)
	if err != nil {
		jsonErr(c, http.StatusBadRequest, err.Error())
		return
	}
	jsonOK(c, result)
}

func handleAdminDispatch(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, http.StatusBadRequest, "参数错误")
		return
	}
	uid := asString(body["userId"])
	owner := uid
	if owner == "" {
		owner = "admin"
	}
	actor := &actorInfo{Owner: owner, IsAdmin: true, UserID: uid}
	result, err := dispatchDownload(actor, body)
	if err != nil {
		jsonErr(c, http.StatusBadRequest, err.Error())
		return
	}
	jsonOK(c, result)
}
