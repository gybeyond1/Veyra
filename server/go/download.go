package main

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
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
	"sync/atomic"
	"time"
)

// 下载模块：任务 CRUD、异步下载/解密/合并、本地导入、下发到设备或存储。
// 务实实现：每集 4 路并发下载；合并先 -c copy，失败逐集转码归一化再拼。

var (
	dlCtrlMu       sync.Mutex
	runningTasks   = map[string]bool{}
	retryRequested = map[string]bool{}
	dlCancel       = map[string]bool{}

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

// ---------- 环境变量/配置助手（默认值对齐原版 downloader.js） ----------

func dlConcurrency() int {
	if cfg.loaded {
		return int(clampInt64(int64(cfg.DownloadConcurrency), 1, 16))
	}
	return int(clampInt64(envInt64("DOWNLOAD_CONCURRENCY", 10), 1, 16))
}

func keepEpisodesDefault() bool {
	if cfg.loaded {
		return cfg.KeepEpisodes
	}
	return envNotZero("VEYRA_KEEP_EPISODES")
}

// reencodeEnabled 管理员面板开关（issue #35）：关=下载/合并保留源编码与码率，
// 只剩合并混编对齐的少数集转码兜底。与环境变量与运算，存量 env 关的升级不变。
func reencodeEnabled() bool {
	if settingsStore == nil {
		return true
	}
	return settingsStore.get().TranscodeEnabled
}

func transcodeHEVCEnabled() bool {
	if cfg.loaded {
		return cfg.TranscodeHEVC
	}
	return envNotZero("VEYRA_TRANSCODE_HEVC")
}

func huangguoCodec() string {
	if cfg.loaded && cfg.HuangguoCodec != "" {
		return cfg.HuangguoCodec
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("VEYRA_HUANGGUO_CODEC")), "main") {
		return "main"
	}
	return "hevc"
}

func localScanInterval() time.Duration {
	ms := envInt64("VEYRA_LOCAL_SCAN_MS", 60000)
	if cfg.loaded {
		ms = cfg.LocalScanMS
	}
	if ms <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

func hgFetchGap() time.Duration {
	ms := envInt64("HG_FETCH_GAP_MS", 1500)
	if cfg.loaded {
		ms = cfg.HGFetchGapMS
	}
	if ms < 0 {
		ms = 0
	}
	return time.Duration(ms) * time.Millisecond
}

func hgCooldown() time.Duration {
	ms := envInt64("HG_COOLDOWN_MS", 300000)
	if cfg.loaded {
		ms = cfg.HGCoolDownMS
	}
	if ms < 60000 {
		ms = 60000
	}
	return time.Duration(ms) * time.Millisecond
}

// ---------- 取流串行 + 最小间隔 + 空响应冷却（原版 serialFetch / videoModelByEpisode） ----------
// 播放接口对同一出口 IP 的并发极其敏感：并行取流几秒就把匿名配额打光，
// 之后整段时间全回 200 + 0 字节。下载取流全局串行、间隔 HG_FETCH_GAP_MS；
// 连续 3 次空响应进入冷却（普通/合集分开计），冷却期内直接报错不再发请求，
// 继续重试只会把出口 IP 封更久。

var (
	hgFetchMu       sync.Mutex
	hgLastFetchAt   time.Time
	hgEmptyStreak   = map[string]int{}
	hgCooldownUntil = map[string]time.Time{}
	hgRateLimitedRE = regexp.MustCompile(`(?i)200\s*/\s*0B|空正文|empty response|取流结果为空`)
)

func hgKind(album bool) string {
	if album {
		return "album"
	}
	return "short"
}

// serialHGFetch 串行执行一次取流并执行间隔/冷却策略。
func serialHGFetch(episodeID string, album bool) (map[string]any, error) {
	kind := hgKind(album)
	hgFetchMu.Lock()
	defer hgFetchMu.Unlock()
	if until := hgCooldownUntil[kind]; time.Now().Before(until) {
		left := int(time.Until(until).Minutes()) + 1
		return nil, fmt.Errorf("上游限流冷却中（约剩 %d 分钟）：继续重试只会让出口 IP 被封更久，请稍后再试", left)
	}
	if gap := hgFetchGap(); gap > 0 && !hgLastFetchAt.IsZero() {
		if wait := gap - time.Since(hgLastFetchAt); wait > 0 {
			time.Sleep(wait)
		}
	}
	hgLastFetchAt = time.Now()
	got, err := fetchFromHGFetch(episodeID, album, "auto") // 下载任务不带画质，保持最高档
	if err == nil && asString(got["url"]) == "" {
		err = fmt.Errorf("取流结果为空")
	}
	if err != nil {
		if hgRateLimitedRE.MatchString(err.Error()) {
			hgEmptyStreak[kind]++
			if hgEmptyStreak[kind] >= 3 && !time.Now().Before(hgCooldownUntil[kind]) {
				hgCooldownUntil[kind] = time.Now().Add(hgCooldown())
				log.Printf("[stream] %s 连续 %d 次空响应（%v），进入 %d 分钟冷却", kind, hgEmptyStreak[kind], err, int(hgCooldown().Minutes()))
			}
		}
		return nil, err
	}
	hgEmptyStreak[kind] = 0
	return got, nil
}

// resetHGEmptyStreak 普通语义失败但合集语义成功时撤销普通计数：
// 合集回空不代表出口被限，别把普通短剧一起拖进冷却。
func resetHGEmptyStreak(album bool) {
	hgFetchMu.Lock()
	hgEmptyStreak[hgKind(album)] = 0
	hgFetchMu.Unlock()
}

func hgInCooldown(album bool) bool {
	hgFetchMu.Lock()
	defer hgFetchMu.Unlock()
	return time.Now().Before(hgCooldownUntil[hgKind(album)])
}

// ---------- 逐集转 H.265 串行队列 ----------
// 下载是多集并发，转码同时跑会把 NAS CPU 打满还会拖慢下载：全局串行。
var transcodeMu sync.Mutex

func queueTranscodeToHevc(file, label string) {
	transcodeMu.Lock()
	defer transcodeMu.Unlock()
	transcodeToHevc(file, label)
}

// ---------- 下载进度百分比 ----------
// percent 以「已落盘集数 + 在下分集的字节进度（每集按 100MB 估算封顶）」/ 总集数计，
// 下载中封顶 98，ready/done 才 100。并发多集时聚合计算，不互相覆盖回退。
type dlProgress struct {
	mu       sync.Mutex
	id       string
	total    int
	received map[int]int64
	lastPct  int
}

func newDLProgress(id string, total int) *dlProgress {
	return &dlProgress{id: id, total: total, received: map[int]int64{}, lastPct: -1}
}

func (p *dlProgress) report(index int, received int64) {
	if p == nil || p.total <= 0 {
		return
	}
	p.mu.Lock()
	if received >= 0 {
		p.received[index] = received
	} else {
		delete(p.received, index)
	}
	frac := 0.0
	for _, n := range p.received {
		f := float64(n) / 1e8
		if f > 1 {
			f = 1
		}
		frac += f
	}
	p.mu.Unlock()
	done := 0
	withTask(p.id, func(t *downloadTask) { done = doneCount(t) })
	pct := int((float64(done) + frac) / float64(p.total) * 100)
	if pct > 98 {
		pct = 98
	}
	if pct < 0 {
		pct = 0
	}
	p.mu.Lock()
	if pct <= p.lastPct {
		p.mu.Unlock()
		return
	}
	p.lastPct = pct
	p.mu.Unlock()
	updateTask(p.id, func(t *downloadTask) {
		if t.Status == "downloading" || t.Status == "queued" {
			t.Progress.Percent = pct
			t.Progress.Episode = done
			t.Progress.Total = p.total
		}
	})
}

func (p *dlProgress) finishEpisode(index int) { p.report(index, -1) }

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

// rescanTaskFiles 按任务目录分集文件重建每集状态：文件在=成功保留，缺失=失败待补下。
// 返回失败集数。调用方须在 downloadsStore 锁内（initDownloader 的 update 里）。
func rescanTaskFiles(t *downloadTask) int {
	dir := taskDir(t)
	cleanEncFiles(dir)
	prevErr := map[int]string{}
	for _, f := range t.FailedEpisodes {
		prevErr[f.Index] = f.Error
	}
	t.FailedEpisodes = []failedEpisode{}
	for _, ep := range t.Episodes {
		if ep == nil {
			continue
		}
		ok := false
		if st, err := os.Stat(filepath.Join(dir, epName(ep.Index))); err == nil && st.Size() > 0 {
			ok = true
		}
		ep.OK = ok
		ep.Failed = !ok
		if !ok {
			msg := prevErr[ep.Index]
			if msg == "" {
				msg = ep.Error
			}
			if msg == "" {
				msg = "分集缺失，待重试补下"
			}
			t.FailedEpisodes = append(t.FailedEpisodes, failedEpisode{Index: ep.Index, Error: msg})
		}
	}
	return len(t.FailedEpisodes)
}

// syncReadyCount ready 任务对外集数以「每集是否真的落盘」为准（原版 syncReadyCount）：
// 补下/断点续传/重启恢复的分集也要计入，别出现 doneCount 与 detail 数字打架。
func syncReadyCount(t *downloadTask) {
	if t == nil || len(t.Episodes) == 0 {
		return
	}
	ok := doneCount(t)
	total := len(t.Episodes)
	t.Progress.Episode = ok
	t.Progress.Total = total
	if t.Progress.Detail != "" {
		re := regexp.MustCompile(`已下载 \d+/\d+ 集`)
		t.Progress.Detail = re.ReplaceAllString(t.Progress.Detail, fmt.Sprintf("已下载 %d/%d 集", ok, total))
	}
}

func initDownloader() {
	if downloadsStore != nil {
		// 重启重扫（原版 loadTasks）：未完成任务标记中断，并按分集文件实际存在
		// 情况重建成功/失败清单——已下载的分集保留，重启后重试失败集只补缺失的，
		// 不会整季重下。旧版本遗留的 failed（无 failedEpisodes）同样重建。
		_ = downloadsStore.update(func(d *downloadsData) error {
			if d.Tasks == nil {
				d.Tasks = map[string]*downloadTask{}
			}
			for _, t := range d.Tasks {
				if t == nil {
					continue
				}
				if t.Episodes == nil {
					t.Episodes = []*episodeItem{}
				}
				// 老版本留下的一排「第NN集.enc」中间文件一律清掉（本地导入目录是用户原文件，不动）
				if !t.LocalImport {
					cleanEncFiles(taskDir(t))
				}
				interrupted := t.Status == "downloading" || t.Status == "merging" || t.Status == "queued"
				legacyFailed := t.Status == "failed" && t.FailedEpisodes == nil &&
					!strings.Contains(t.Error, "合并失败")
				if t.LocalImport && interrupted {
					// 本地导入任务分集是用户原始文件名，rescan 按「第NN集.mp4」找会全判失败；
					// 合并中断直接回 ready 可重新合并，文件清单由 importLocalVideos 刷新。
					t.Status = "ready"
					t.Error = ""
					t.FailedEpisodes = []failedEpisode{}
					interrupted = false
					legacyFailed = false
				}
				if interrupted || legacyFailed {
					if interrupted {
						t.Status = "failed"
					}
					failedCount := rescanTaskFiles(t)
					if interrupted {
						if failedCount > 0 {
							t.Error = fmt.Sprintf("服务重启，任务中断（%d 集待补下，可重试失败集）", failedCount)
						} else {
							t.Error = "服务重启，任务中断"
						}
						t.Progress.Phase = "failed"
						t.Progress.Detail = "服务重启，可重试失败集或重新合并"
						t.Progress.Episode = doneCount(t)
						t.Progress.Total = len(t.Episodes)
						if len(t.Episodes) > 0 {
							t.Progress.Percent = doneCount(t) * 100 / len(t.Episodes)
						}
					}
					t.UpdatedAt = nowMs()
				}
				if t.FailedEpisodes == nil {
					t.FailedEpisodes = []failedEpisode{}
				}
				if t.Status == "ready" && !t.LocalImport {
					// ready 也重扫一遍文件：分集被外部删掉/补齐时状态跟磁盘对齐
					rescanTaskFiles(t)
					// rescan 会把缺集写进 failedEpisodes；ready 的失败清单本就该反映缺集，
					// 但全部都在时保持空清单。
					syncReadyCount(t)
				}
				// 上传中途重启：uploading 永远不会有人收尾，退回 pending 让监视器重传
				if t.Upload != nil && t.Upload.Status == "uploading" {
					t.Upload.Status = "pending"
					t.Upload.StartedAt = 0
				}
			}
			return nil
		})
	}
	// 上传监视器（每 5 秒扫一次已完成且待上传的任务），实现在 storage.go。
	startUploadMonitor()
	// 本地合并目录：启动先扫一次，之后定时重扫（VEYRA_LOCAL_SCAN_MS，默认 60 秒，0 关）。
	// 用户把剧集文件夹丢进 <DownloadDir>/本地合并 后自动建任务，无需重启。
	if res := importLocalVideos(); res.Imported > 0 {
		log.Printf("[download] 本地视频导入 %d 部：%s", res.Imported, strings.Join(res.Titles, "、"))
	}
	if interval := localScanInterval(); interval > 0 {
		go func() {
			tick := time.NewTicker(interval)
			defer tick.Stop()
			for range tick.C {
				importLocalVideos()
			}
		}()
	}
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
	if t.Status == "done" || t.Status == "ready" {
		percent = 100
	}
	if percent < 0 {
		percent = 0
	}
	if percent > 100 {
		percent = 100
	}
	if (t.Status == "downloading" || t.Status == "queued") && percent > 98 {
		percent = 98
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
		"status": t.Status, "cover": normalizeCover(t.Cover), "output": t.Output, "progress": p,
		"error": t.Error, "failedEpisodes": failed,
		"createdAt": t.CreatedAt, "updatedAt": t.UpdatedAt,
		"episodeCount": len(t.Episodes), "owner": t.Owner, "episodes": nums,
		"upload": upload, "percent": percent, "detail": detail,
		"mergeAfterDownload":       t.MergeAfterDownload,
		"deleteEpisodesAfterMerge": t.DeleteEpisodesAfterMerge,
		"doneCount":                doneCount(t), "totalCount": total,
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
	// 私密五源 id：下载到 NAS 必须按剧所属的源取址，只传 seriesId 后端无从分辨，
	// 旧链一律按黄果 AI 解析，非黄果 AI 的剧全灭。非法/缺省留空走旧链+探源兜底。
	site := ""
	if source == "huangguo" {
		site = validPrivateSite(asString(body["site"]))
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
	// 374 下载弹窗两勾选：下载完合并 / 合并完删除分集（后者依赖前者）。
	// 选择落任务持久化（keepEpisodes 同步），重试/重触发沿用不回落默认。
	mergeAfter, _ := body["mergeAfterDownload"].(bool)
	deleteAfterMerge, _ := body["deleteEpisodesAfterMerge"].(bool)
	if !mergeAfter {
		deleteAfterMerge = false
	}
	var keepEpisodes *bool
	if v, ok := body["keepEpisodes"].(bool); ok {
		keepEpisodes = &v
	}
	if mergeAfter {
		keep := !deleteAfterMerge
		keepEpisodes = &keep
	}
	if upload != nil {
		// 远程服务器不给用户合并勾选：内部下完自动合并再上传。
		mergeAfter = true
		if keepEpisodes == nil {
			keep := true
			keepEpisodes = &keep
		}
	}
	now := nowMs()
	t := &downloadTask{
		ID: randHex(8), Source: source, Site: site, Title: sanitizeName(asString(body["title"])),
		SeriesID: asString(body["seriesId"]), Cover: normalizeCover(asString(body["cover"])),
		Episodes: eps, Status: "queued", Owner: owner, Output: "",
		FailedEpisodes: []failedEpisode{},
		Progress:       taskProgress{Phase: "queued", Total: len(eps), Detail: "排队中"},
		CreatedAt:      now, UpdatedAt: now, Error: "", Upload: upload,
		KeepEpisodes: keepEpisodes, MergeAfterDownload: mergeAfter,
		DeleteEpisodesAfterMerge: deleteAfterMerge,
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

// 红果 CDN 校验 Referer：带 hongguoduanju.com 反而 403（NAS 实测），必须不带；
// UA 与 Node 版一致（有 key 走 App UA，无 key 走浏览器 UA）。
const hongguoVideoUA = "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"
const browserUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

// curlDownload 下载一集到 dest。referer 只给网页源直链带（镜像站防盗链），
// 红果 App 源 CDN 带 Referer 反而 403，必须不带（NAS 实测）。
// progress 非 nil 时轮询 dest 文件大小回报字节进度（百分比用）。
func curlDownload(target, dest, key, referer string, progress func(int64)) error {
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		return fmt.Errorf("这一集没取到播放地址（%s）", map[bool]string{true: "地址为空，多半是取流服务没拿到 episode_id", false: "地址格式非法：" + truncateStr(target, 40)}[target == ""])
	}
	ua := browserUA
	if hexKeyRE.MatchString(key) {
		ua = hongguoVideoUA
	}
	args := []string{
		"-fL", "-sS", "--globoff", "--retry", "2", "--retry-delay", "1",
		"--connect-timeout", "15", "--max-time", "3600",
		// 空闲 20 秒没数据就当连接废了换地址（原版 httpGet 20s idle 超时）
		"--speed-limit", "1024", "--speed-time", "20",
		"-A", ua, "-H", "Accept-Encoding: identity",
	}
	if referer != "" {
		args = append(args, "-e", referer)
	}
	args = append(args, "-o", dest, target)
	cmd := exec.Command("curl", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case err := <-done:
			if progress != nil {
				if st, serr := os.Stat(dest); serr == nil {
					progress(st.Size())
				}
			}
			if err != nil {
				_ = os.Remove(dest)
				if msg := strings.TrimSpace(stderr.String()); msg != "" {
					return fmt.Errorf("%s", firstLine(msg))
				}
				return err
			}
			return nil
		case <-tick.C:
			if progress != nil {
				if st, serr := os.Stat(dest); serr == nil {
					progress(st.Size())
				}
			}
		}
	}
}

// downloadWithFallback 多 CDN 地址依次尝试（main 失败切 backup）。
func downloadWithFallback(urls []string, dest, key, referer string, progress func(int64)) error {
	var list []string
	for _, u := range urls {
		if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
			list = append(list, u)
		}
	}
	if len(list) == 0 {
		return fmt.Errorf("这一集没拿到播放地址（取流返回空，检查后端 HG_SIGNER 是否配置）")
	}
	var lastErr error
	for _, u := range list {
		if lastErr = curlDownload(u, dest, key, referer, progress); lastErr == nil {
			return nil
		}
		log.Printf("[download] 地址下载失败 %s...: %v", truncateStr(u, 70), lastErr)
	}
	return lastErr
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
	downloadsStore.mutate(func(d *downloadsData) {
		t := d.Tasks[id]
		if t == nil {
			return
		}
		t.UpdatedAt = nowMs()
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

// ---------- 网页源保底（原版 hongguo-app.js fetchWebUrl） ----------
// App 取流拿不到地址时，NAS 自抓镜像站播放页 #videoInitialData 的 videoSrc，
// 2026-11 改版后详情页不塞地址，改由 /api/videos/:id/play 单独下发。
// 与手机端 HuangguoAi.MIRRORS / 后端播放链 hgaiMirrors 对齐：0624.gitiecgad.cc
// 已不解析（旧下载链还把它排第二，朋友 NAS 上页面全 404 就是走的这组旧镜像），
// thu 保留作最后兜底。
var mirrorOrigins = []string{
	"https://huangguoai.io",
	"https://huangguodrama.io",
	"https://thu.pqhybuxo.cc",
}

var videoInitialDataRE = regexp.MustCompile(`(?s)<script[^>]*id="videoInitialData"[^>]*>(.*?)</script>`)

func fetchWebURL(id string, episode int) (string, string, error) {
	for _, origin := range mirrorOrigins {
		path := fmt.Sprintf("/video/%s/", id)
		if episode != 1 {
			path = fmt.Sprintf("/video/%s/ep-%d/", id, episode)
		}
		fr, err := curlFetch(origin+path, fetchOptions{
			Headers: map[string]string{"Referer": origin + "/"},
			Proxy:   cfg.BackendProxy, Timeout: 20 * time.Second, MaxBytes: 4 << 20,
		})
		if err != nil || fr.Status != 200 {
			continue
		}
		m := videoInitialDataRE.FindSubmatch(fr.Body)
		if m == nil {
			continue
		}
		var data map[string]any
		if json.Unmarshal(m[1], &data) != nil {
			continue
		}
		src := asString(data["videoSrc"])
		if !strings.HasPrefix(src, "http://") && !strings.HasPrefix(src, "https://") {
			apiURL := fmt.Sprintf("%s/api/videos/%s/play?ep=%d", origin, id, episode)
			if api, aerr := curlFetch(apiURL, fetchOptions{
				Headers: map[string]string{"Referer": origin + "/video/" + id + "/"},
				Proxy:   cfg.BackendProxy, Timeout: 20 * time.Second, MaxBytes: 1 << 20,
			}); aerr == nil && api.Status == 200 {
				var root map[string]any
				if json.Unmarshal(api.Body, &root) == nil {
					src = asString(asMap(root["data"])["video_url"])
				}
			}
		}
		if strings.HasPrefix(src, "http://") || strings.HasPrefix(src, "https://") {
			return src, origin, nil
		}
	}
	return "", "", fmt.Errorf("网页源播放地址获取失败")
}

// ================= 黄果（私密）源 NAS 下载（原版 downloader.js 同段移植） =================
// 链路：每集页面 #videoInitialData.videoSrc（空了走 playback 接口）
//   → m3u8(master) 递归展开（解包 video.225600.xyz 代理层/相对路径补全/子流）
//   → 下载全部分片 + #EXT-X-KEY（AES-128）+ #EXT-X-MAP → 写本地 playlist
//   → ffmpeg -c copy 封装 mp4。与播放同源取流，兼容源站防盗链与加密。

var huangguoSites = mirrorOrigins

type hgRequestOpts struct {
	method     string
	body       []byte
	headers    map[string]string
	noIdentity bool
}

// hgRequest 黄果抓取：走后端代理（settings.backendProxy），https 传输失败降级 http 重试，
// 压缩体兜底解压（个别源站/代理无视 identity 仍返回 gzip/deflate）。
func hgRequest(rawURL string, referer string, maxBytes int, opts hgRequestOpts) ([]byte, error) {
	// curl globbing 安全：源站分片文件名可能含未编码的 ()[]{}，curl 会按 glob 解析报错
	escaped := strings.NewReplacer("[", "%5B", "]", "%5D", "(", "%28", ")", "%29", "{", "%7B", "}", "%7D").Replace(rawURL)
	headers := map[string]string{
		"User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
		"Accept":     "*/*",
	}
	if !opts.noIdentity {
		headers["Accept-Encoding"] = "identity"
	}
	if referer != "" {
		headers["Referer"] = referer
	}
	for k, v := range opts.headers {
		headers[k] = v
	}
	method := opts.method
	if method == "" {
		method = "GET"
	}
	attempt := func(u string) ([]byte, error) {
		fr, err := curlFetch(u, fetchOptions{
			Method: method, Headers: headers, Body: opts.body,
			Proxy: cfg.BackendProxy, Timeout: 30 * time.Second,
			MaxBytes: maxBytes, Redirects: 5,
		})
		if err != nil {
			return nil, err
		}
		if fr.Status < 200 || fr.Status >= 300 {
			return nil, fmt.Errorf("HTTP %d", fr.Status)
		}
		body := fr.Body
		if len(body) > 2 {
			if body[0] == 0x1f && body[1] == 0x8b {
				if zr, zerr := gzip.NewReader(bytes.NewReader(body)); zerr == nil {
					if plain, rerr := io.ReadAll(zr); rerr == nil {
						body = plain
					}
				}
			} else if body[0] == 0x78 && (body[1] == 0x9c || body[1] == 0x01 || body[1] == 0x5e || body[1] == 0xda) {
				if zr, zerr := zlib.NewReader(bytes.NewReader(body)); zerr == nil {
					if plain, rerr := io.ReadAll(zr); rerr == nil {
						body = plain
					}
				}
			}
		}
		return body, nil
	}
	body, err := attempt(escaped)
	if err != nil && strings.HasPrefix(escaped, "https://") {
		// https 握手/连接失败自动降级 http（部分 CDN https 端口不稳，与播放代理一致）；
		// HTTP 状态错误不降级（attempt 对状态码返回的也是 error，按消息区分）。
		if !strings.HasPrefix(err.Error(), "HTTP ") {
			return attempt("http://" + escaped[len("https://"):])
		}
	}
	return body, err
}

// unwrapHgProxy 解包源站自带代理层：video.225600.xyz:1314/api/huangguo-proxy?url=<真实分片>
func unwrapHgProxy(uri string) string {
	u, err := url.Parse(uri)
	if err == nil && strings.Contains(u.Hostname(), "video.225600.xyz") &&
		strings.HasSuffix(u.Path, "/api/huangguo-proxy") {
		if inner := u.Query().Get("url"); inner != "" {
			if iu, ierr := url.Parse(inner); ierr == nil && iu.Host != "" {
				return iu.String()
			}
		}
	}
	return uri
}

func resolveHuangguoURI(uri, base string) string {
	b, err := url.Parse(base)
	if err != nil {
		return uri
	}
	ref, err := url.Parse(unwrapHgProxy(uri))
	if err != nil {
		return uri
	}
	return b.ResolveReference(ref).String()
}

func isGarbledText(text string) bool {
	if text == "" {
		return false
	}
	bad, total := 0, 0
	for _, ch := range text {
		total++
		if ch == '�' || (ch < 32 && ch != '\n' && ch != '\r' && ch != '\t') {
			bad++
		}
	}
	return total > 0 && float64(bad)/float64(total) > 0.02
}

type hgM3U8Plan struct {
	segments []string
	durs     []float64
	keys     []string
	mapURI   string
	mediaSeq int
}

var (
	hgKeyURIRE = regexp.MustCompile(`URI="([^"]+)"`)
	hgExtinfRE = regexp.MustCompile(`#EXTINF:([\d.]+)`)
)

// expandHuangguoM3U8 展开 m3u8：master 含子流则递归取子流（逐条试，失败换下一条；
// 全失败但 master 自身有分片则回退自身）。双策略请求：先模仿播放代理（不带
// Accept-Encoding），拿到乱码/二进制再换 identity 重试。
func expandHuangguoM3U8(masterURL, referer string, headers map[string]string, depth int) (*hgM3U8Plan, error) {
	if depth > 5 {
		return nil, fmt.Errorf("m3u8 层级过深")
	}
	body, err := hgRequest(masterURL, referer, 10<<20, hgRequestOpts{noIdentity: true, headers: headers})
	if err != nil {
		return nil, err
	}
	text := string(body)
	if isGarbledText(text) {
		log.Printf("[huangguo] master %s 无编码头请求返回乱码 bytes=%d，换 identity 重试", truncateStr(masterURL, 90), len(body))
		body, err = hgRequest(masterURL, referer, 10<<20, hgRequestOpts{headers: headers})
		if err != nil {
			return nil, err
		}
		text = string(body)
	}
	if isGarbledText(text) {
		return nil, fmt.Errorf("m3u8 内容异常（二进制/乱码）bytes=%d", len(body))
	}
	if !strings.Contains(text, "#EXT") {
		return nil, fmt.Errorf("返回内容不是 m3u8 播放列表（疑似分片二进制）bytes=%d", len(body))
	}
	plan := &hgM3U8Plan{}
	var subStreams []string
	pendingDur := 0.0
	expectSub := false
	for _, raw := range strings.Split(text, "\n") {
		line := strings.TrimSpace(raw)
		switch {
		case strings.HasPrefix(line, "#EXT-X-KEY"):
			if m := hgKeyURIRE.FindStringSubmatch(line); m != nil {
				plan.keys = append(plan.keys, resolveHuangguoURI(m[1], masterURL))
			}
		case strings.HasPrefix(line, "#EXT-X-MAP"):
			if m := hgKeyURIRE.FindStringSubmatch(line); m != nil {
				plan.mapURI = resolveHuangguoURI(m[1], masterURL)
			}
		case strings.HasPrefix(line, "#EXT-X-MEDIA-SEQUENCE"):
			if i := strings.Index(line, ":"); i >= 0 {
				if v, verr := strconv.Atoi(strings.TrimSpace(line[i+1:])); verr == nil && v >= 0 {
					plan.mediaSeq = v
				}
			}
		case strings.HasPrefix(line, "#EXTINF"):
			if m := hgExtinfRE.FindStringSubmatch(line); m != nil {
				pendingDur, _ = strconv.ParseFloat(m[1], 64)
			}
		case strings.HasPrefix(line, "#EXT-X-STREAM-INF"):
			expectSub = true
		case strings.HasPrefix(line, "#EXT-X-MEDIA"):
			// 音轨/字幕声明自带 URI，不是子流，跳过
			expectSub = false
		case line != "" && !strings.HasPrefix(line, "#"):
			if strings.ContainsRune(line, '�') {
				continue
			}
			uri := resolveHuangguoURI(line, masterURL)
			if !strings.HasPrefix(uri, "http://") && !strings.HasPrefix(uri, "https://") {
				continue
			}
			if expectSub {
				subStreams = append(subStreams, uri)
				expectSub = false
				continue
			}
			plan.segments = append(plan.segments, uri)
			dur := pendingDur
			if dur == 0 {
				dur = 4.0
			}
			plan.durs = append(plan.durs, dur)
			pendingDur = 0
		}
	}
	if len(subStreams) > 0 {
		var lastErr error
		for _, sub := range subStreams {
			log.Printf("[huangguo] 展开子流 %s", truncateStr(sub, 90))
			got, serr := expandHuangguoM3U8(sub, referer, headers, depth+1)
			if serr == nil {
				return got, nil
			}
			lastErr = serr
			log.Printf("[huangguo] 子流展开失败 %s: %v", truncateStr(sub, 90), serr)
		}
		if len(plan.segments) > 0 {
			log.Printf("[huangguo] 子流全部失败，回退 master 自身分片 %d 个", len(plan.segments))
			return plan, nil
		}
		if lastErr != nil {
			return nil, lastErr
		}
		return nil, fmt.Errorf("所有子流展开失败")
	}
	return plan, nil
}

// fetchHuangguoStreams 2026-11 改版：播放地址由 POST playback 下发（streams.main/hevc）。
func fetchHuangguoStreams(site, seriesID string, number int) (main, hevc string, cdn map[string]any, err error) {
	api := fmt.Sprintf("%s/api/videos/%s/episodes/%d/playback", site, seriesID, number)
	// 请求头与手机端 edgePost / 后端播放链 hgaiJSONAt 对齐（Origin + 站点根 Referer +
	// Accept-Language）：旧下载链只带播放页 Referer、无 Origin，源站按出口/请求头
	// 风控时 playback 直接不下发 streams，日志里只剩一句「未下发」无从排查。
	raw, err := hgRequest(api, site+"/", 1<<20, hgRequestOpts{
		method: "POST", body: []byte("{}"),
		headers: map[string]string{
			"Content-Type": "application/json", "Accept": "application/json",
			"Origin": site, "Accept-Language": "zh-CN,zh;q=0.9",
			"User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
		},
	})
	if err != nil {
		return "", "", nil, err
	}
	var root map[string]any
	if json.Unmarshal(raw, &root) != nil {
		return "", "", nil, fmt.Errorf("playback 响应非 JSON")
	}
	// 信封 status/msg 必须透传：源站拒绝（地域/出口风控/剧不存在）时 status!=1 且
	// msg 写明原因，旧代码吞掉只报「未下发 streams」，朋友与 Gy 两边都查无可查。
	if st8 := asString(root["status"]); st8 != "" && st8 != "1" {
		msg := strings.TrimSpace(asString(root["msg"]))
		if msg == "" {
			msg = "接口没有返回数据"
		}
		return "", "", nil, fmt.Errorf("playback 被源站拒绝：%s", truncateStr(msg, 120))
	}
	data := asMap(root["data"])
	st := asMap(data["streams"])
	main, hevc = asString(st["main"]), asString(st["hevc"])
	if main == "" {
		main = asString(data["video_url"])
	}
	if hevc == "" {
		hevc = asString(data["video_url_hevc"])
	}
	if main == "" && hevc == "" {
		msg := strings.TrimSpace(asString(root["msg"]))
		if msg != "" {
			return "", "", nil, fmt.Errorf("playback 未下发 streams（源站：%s）", truncateStr(msg, 120))
		}
		return "", "", nil, fmt.Errorf("playback 未下发 streams")
	}
	return main, hevc, asMap(data["cdn"]), nil
}

// resolveHuangguoSource 取一集播放地址：playback 优先（与手机/后端播放链一致，
// 2026-11 后详情页已不塞 videoSrc，旧链先抓页面只会先吃一个 404 再走 playback），
// playback 全镜像失败才回退页面 #videoInitialData.videoSrc。
// codec=hevc 时主选 HEVC（同画质体积约 40%），源站没给 HEVC 自动落回 main。
func resolveHuangguoSource(seriesID string, number int, codec string) (src string, cdn map[string]any, err error) {
	var errs []string
	for _, site := range huangguoSites {
		pageReferer := site + "/video/" + seriesID + "/"
		main, hevc, c, serr := fetchHuangguoStreams(site, seriesID, number)
		if serr == nil {
			cdn = c
			if codec == "hevc" {
				src = hevc
				if src == "" {
					src = main
					log.Printf("[huangguo] 第 %d 集 源站无 HEVC，回退 main", number)
				}
			} else {
				src = main
				if src == "" {
					src = hevc
				}
			}
			if src != "" {
				log.Printf("[huangguo] 第 %d 集 playback 解析成功 site=%s codec=%s master=%s",
					number, strings.TrimPrefix(site, "https://"), codec, truncateStr(src, 110))
				return resolveHuangguoURI(src, pageReferer), cdn, nil
			}
		}
		errs = append(errs, strings.TrimPrefix(site, "https://")+":playback "+serr.Error())
		log.Printf("[huangguo] 第 %d 集 playback 解析失败 site=%s seriesId=%s 原因: %v",
			number, strings.TrimPrefix(site, "https://"), seriesID, serr)
		// 页面兜底：老剧/老镜像详情页可能还塞 videoSrc
		pageURL := pageReferer
		if number != 1 {
			pageURL = fmt.Sprintf("%s/video/%s/ep-%d/", site, seriesID, number)
		}
		if page, perr := hgRequest(pageURL, pageReferer, 3<<20, hgRequestOpts{}); perr == nil {
			if m := videoInitialDataRE.FindSubmatch(page); m != nil {
				var data map[string]any
				if json.Unmarshal(m[1], &data) == nil {
					src = asString(data["videoSrc"])
					if src == "" {
						if list := asSlice(data["videoSrcList"]); len(list) > 0 {
							src = asString(list[0])
						}
					}
				}
			}
			if src != "" {
				log.Printf("[huangguo] 第 %d 集 页面解析成功 site=%s master=%s",
					number, strings.TrimPrefix(site, "https://"), truncateStr(src, 110))
				return resolveHuangguoURI(src, pageReferer), nil, nil
			}
			errs = append(errs, strings.TrimPrefix(site, "https://")+"页面:videoSrc 为空")
		} else {
			errs = append(errs, strings.TrimPrefix(site, "https://")+"页面:"+perr.Error())
		}
	}
	return "", nil, fmt.Errorf("解析播放地址失败（%s）。若这部剧不是黄果 AI 源的，请确认提交下载时选对了内容源；"+
		"若是黄果 AI，多半是 NAS 出口被源站风控/地域限制，可在管理台给后端配代理后重试", strings.Join(errs, " | "))
}

func cleanupHgFiles(files ...[]string) {
	for _, list := range files {
		for _, f := range list {
			if f != "" {
				_ = os.Remove(f)
			}
		}
	}
}

// huangguoDownloadEpisodeAs 下载一整集到 plainFile（明文 MP4），失败抛错并清理中间文件。
func huangguoDownloadEpisodeAs(seriesID string, number int, dir, plainFile, codec string) error {
	masterURL, cdn, err := resolveHuangguoSource(seriesID, number, codec)
	if err != nil {
		return err
	}
	// Referer 用主站域名（源站/CDN 防盗链校验播放页域名）
	referer := "https://huangguoai.io/video/" + seriesID + "/"
	if number != 1 {
		referer += fmt.Sprintf("ep-%d/", number)
	}
	authHeaders := map[string]string{}
	if cdn != nil && asString(cdn["authKey"]) != "" && asString(cdn["authValue"]) != "" {
		authHeaders[asString(cdn["authKey"])] = asString(cdn["authValue"])
	}
	segReferers := []string{referer}
	for _, site := range []string{"https://huangguodrama.io", "https://thu.pqhybuxo.cc"} {
		r := site + "/video/" + seriesID + "/"
		if number != 1 {
			r += fmt.Sprintf("ep-%d/", number)
		}
		segReferers = append(segReferers, r)
	}
	return downloadM3U8Episode(masterURL, referer, authHeaders, segReferers, number, dir, plainFile, codec == "hevc", "huangguo")
}

// downloadM3U8Episode 通用 m3u8 整集下载：展开 master/子流 → 并发下分片+KEY+MAP
// → 本地 playlist → ffmpeg -c copy 封装 mp4。黄果 AI 与其余私密五源共用，
// 差别只在取址链与 Referer/Cookie/UA 请求头。
func downloadM3U8Episode(masterURL, referer string, headers map[string]string, segReferers []string, number int, dir, plainFile string, tagHEVC bool, tag string) error {
	plan, err := expandHuangguoM3U8(masterURL, referer, headers, 0)
	if err != nil {
		log.Printf("[%s] 第 %d 集 m3u8 展开失败 master=%s 原因: %v", tag, number, truncateStr(masterURL, 130), err)
		return err
	}
	if len(plan.segments) == 0 {
		return fmt.Errorf("m3u8 无分片")
	}
	log.Printf("[%s] 第 %d 集 m3u8 展开成功 分片=%d keys=%d map=%v",
		tag, number, len(plan.segments), len(plan.keys), plan.mapURI != "")

	var keyFiles []string
	for i, keyURL := range plan.keys {
		var k []byte
		var kerr error
		for attempt := 0; attempt < 4; attempt++ {
			if attempt > 0 {
				time.Sleep(time.Duration(attempt*attempt) * 5 * time.Second)
			}
			k, kerr = hgRequest(keyURL, referer, 1<<20, hgRequestOpts{headers: headers})
			if kerr == nil {
				break
			}
		}
		if kerr != nil {
			log.Printf("[%s] 第 %d 集 KEY 下载失败 %s: %v", tag, number, truncateStr(keyURL, 90), kerr)
			cleanupHgFiles(keyFiles)
			return kerr
		}
		f := filepath.Join(dir, fmt.Sprintf("key-%d-%d.key", number, i))
		if werr := os.WriteFile(f, k, 0o644); werr != nil {
			cleanupHgFiles(keyFiles)
			return werr
		}
		keyFiles = append(keyFiles, f)
	}
	var mapFile string
	if plan.mapURI != "" {
		buf, merr := hgRequest(plan.mapURI, referer, 8<<20, hgRequestOpts{headers: headers})
		if merr != nil {
			log.Printf("[%s] 第 %d 集 init 段下载失败: %v", tag, number, merr)
			cleanupHgFiles(keyFiles)
			return merr
		}
		mapFile = filepath.Join(dir, fmt.Sprintf("init-%d.mp4", number))
		if werr := os.WriteFile(mapFile, buf, 0o644); werr != nil {
			cleanupHgFiles(keyFiles)
			return werr
		}
	}

	// 并发下载全部分片；失败换 Referer 变体依次重试。
	// 帝果(dsd)防盗链对突发并发敏感：NAS 实测 6 并发下到约 144 片后 TLS 被掐
	// (curl exit 35)、随后整站 403，sign 为静态哈希不轮换、换 Referer 无效，
	// 是出口被限流/封禁而非 sign 过期。故 dsd 降 2 并发，单片退避重试，
	// 缺片多轮长暂停续下（等限流解除），不再一轮失败就整集重来继续猛打。
	segFiles := make([]string, len(plan.segments))
	workers := 6
	if tag == "dsd" {
		workers = 2
	}
	if len(plan.segments) < workers {
		workers = len(plan.segments)
	}
	var segErr error
	pauses := []time.Duration{0, 30 * time.Second, 60 * time.Second, 120 * time.Second}
	for round, pause := range pauses {
		missing := []int{}
		for i, f := range segFiles {
			if f == "" {
				missing = append(missing, i)
			}
		}
		if len(missing) == 0 {
			segErr = nil
			break
		}
		if pause > 0 {
			log.Printf("[%s] 第 %d 集 剩余 %d 片未下，暂停 %s 等源站限流解除后第 %d 轮续下",
				tag, number, len(missing), pause, round+1)
			time.Sleep(pause)
		}
		type segJob struct{ i int }
		jobs := make(chan segJob)
		var wg sync.WaitGroup
		var mu sync.Mutex
		failCount := 0
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for job := range jobs {
					i := job.i
					var buf []byte
					var lastErr error
					for attempt := 0; attempt < 3; attempt++ {
						if attempt > 0 {
							time.Sleep(time.Duration(attempt*attempt) * 2 * time.Second)
						}
						for _, rf := range segReferers {
							buf, lastErr = hgRequest(plan.segments[i], rf, 60<<20, hgRequestOpts{headers: headers})
							if lastErr == nil {
								break
							}
						}
						if lastErr == nil {
							break
						}
					}
					if lastErr != nil {
						mu.Lock()
						failCount++
						if segErr == nil {
							segErr = lastErr
						}
						mu.Unlock()
						continue
					}
					ext := "ts"
					if u, uerr := url.Parse(plan.segments[i]); uerr == nil &&
						strings.HasSuffix(strings.ToLower(u.Path), ".m4s") {
						ext = "m4s"
					}
					f := filepath.Join(dir, fmt.Sprintf("seg-%d-%04d.%s", number, i, ext))
					if werr := os.WriteFile(f, buf, 0o644); werr != nil {
						mu.Lock()
						failCount++
						if segErr == nil {
							segErr = werr
						}
						mu.Unlock()
						continue
					}
					segFiles[i] = f
				}
			}()
		}
		for _, i := range missing {
			jobs <- segJob{i: i}
		}
		close(jobs)
		wg.Wait()
		if failCount > 0 {
			log.Printf("[%s] 第 %d 集 第 %d 轮分片失败 %d/%d 首错: %v",
				tag, number, round+1, failCount, len(missing), segErr)
		} else {
			segErr = nil
		}
	}
	if segErr != nil {
		cleanupHgFiles(segFiles, keyFiles, []string{mapFile})
		return segErr
	}
	for i, f := range segFiles {
		if f == "" {
			cleanupHgFiles(segFiles, keyFiles, []string{mapFile})
			return fmt.Errorf("分片下载不完整（第 %d/%d 片缺失）", i+1, len(segFiles))
		}
	}

	// 写本地 playlist（分片/KEY/MAP 用本地相对路径），ffmpeg 原生支持 AES-128 解密与 fMP4 拼接；
	// EXTINF 写真实分片时长，写死 4.0 会让 fMP4 时间轴与音频错位。
	playlist := filepath.Join(dir, fmt.Sprintf("play-%d.m3u8", number))
	var b strings.Builder
	version := 3
	if mapFile != "" {
		version = 6
	}
	fmt.Fprintf(&b, "#EXTM3U\n#EXT-X-VERSION:%d\n#EXT-X-TARGETDURATION:12\n#EXT-X-MEDIA-SEQUENCE:%d\n",
		version, plan.mediaSeq)
	if len(keyFiles) > 0 {
		fmt.Fprintf(&b, "#EXT-X-KEY:METHOD=AES-128,URI=\"%s\"\n", filepath.Base(keyFiles[0]))
	}
	if mapFile != "" {
		fmt.Fprintf(&b, "#EXT-X-MAP:URI=\"%s\"\n", filepath.Base(mapFile))
	}
	for i, f := range segFiles {
		dur := 4.0
		if i < len(plan.durs) && plan.durs[i] > 0 {
			dur = plan.durs[i]
		}
		fmt.Fprintf(&b, "#EXTINF:%v,\n%s\n", dur, filepath.Base(f))
	}
	b.WriteString("#EXT-X-ENDLIST\n")
	if werr := os.WriteFile(playlist, []byte(b.String()), 0o644); werr != nil {
		cleanupHgFiles(segFiles, keyFiles, []string{mapFile})
		return werr
	}
	args := []string{"-allowed_extensions", "ALL", "-i", playlist, "-c", "copy"}
	if tagHEVC {
		args = append(args, "-tag:v", "hvc1")
	}
	args = append(args, "-f", "mp4", "-y", plainFile)
	cmd := exec.Command("ffmpeg", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	runErr := cmd.Run()
	cleanupHgFiles(segFiles, keyFiles, []string{mapFile, playlist})
	if runErr != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = runErr.Error()
		}
		return fmt.Errorf("封装失败: %s", truncateStr(msg, 200))
	}
	if st, serr := os.Stat(plainFile); serr != nil || st.Size() < 1024 {
		return fmt.Errorf("合并产物无效")
	}
	return nil
}

// huangguoDownloadEpisode 默认优选取 HEVC（体积降到 3-5 成）；源站没给或封装失败回退 main。
// 老设备设 VEYRA_HUANGGUO_CODEC=main 只走 main。
func huangguoDownloadEpisode(seriesID string, number int, dir, plainFile string) error {
	order := []string{"hevc", "main"}
	if huangguoCodec() == "main" {
		order = []string{"main"}
	}
	var lastErr error
	for i, codec := range order {
		if lastErr = huangguoDownloadEpisodeAs(seriesID, number, dir, plainFile, codec); lastErr == nil {
			return nil
		}
		_ = os.Remove(plainFile)
		if i+1 < len(order) {
			log.Printf("[huangguo] 第 %d 集 %s 流失败，回退 %s: %v", number, codec, order[i+1], lastErr)
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("黄果下载失败")
	}
	return lastErr
}

// privateSiteDownloadEpisode 非黄果 AI 的私密源（剧果/禁果/黄果旧版/帝果）下载到 NAS：
// 走后端播放链同一套 provider.episode 取址（Referer/Cookie/UA 都由源自己给），
// m3u8 走通用分片下载封装，mp4 直链走 curl 落盘。旧链不管哪源都拿 seriesId 去
// 黄果 AI playback 解析，非黄果 AI 的剧必然页面 404 + playback 不下发 streams——
// 朋友飞牛 NAS 下私密源全失败、手机本地链正常，就是这个（手机按当前源取址）。
func privateSiteDownloadEpisode(site, seriesID string, number int, dir, plainFile string) error {
	provider := srcByID(site)
	if provider == nil || provider.episode == nil {
		return fmt.Errorf("未知私密源 %s，无法下载到 NAS", site)
	}
	play, err := provider.episode(seriesID, number)
	if err != nil {
		return fmt.Errorf("%s 第 %d 集取址失败：%v", provider.name, number, err)
	}
	if play == nil || !(strings.HasPrefix(play.URL, "http://") || strings.HasPrefix(play.URL, "https://")) {
		return fmt.Errorf("%s 第 %d 集没有给出播放地址", provider.name, number)
	}
	headers := map[string]string{}
	if play.Cookie != "" {
		headers["Cookie"] = play.Cookie
	}
	if play.UserAgent != "" {
		headers["User-Agent"] = play.UserAgent
	}
	log.Printf("[%s] 第 %d 集取址成功 master=%s", site, number, truncateStr(play.URL, 110))
	lower := strings.ToLower(play.URL)
	if strings.Contains(lower, ".mp4") || strings.Contains(lower, ".mov") || strings.Contains(lower, ".mkv") {
		return downloadDirectFile(play.URL, play.Referer, headers, plainFile)
	}
	return downloadM3U8Episode(play.URL, play.Referer, headers, []string{play.Referer}, number, dir, plainFile, false, site)
}

// downloadDirectFile mp4 等直链整集落盘：带源站 Referer/Cookie/UA 与后端代理，
// 与 hgRequest 同出口（管理台 backendProxy），避免播放能走代理、下载直连被风控。
func downloadDirectFile(rawURL, referer string, headers map[string]string, dest string) error {
	args := []string{"-fL", "-sS", "--globoff", "--retry", "2", "--retry-delay", "1",
		"--connect-timeout", "15", "--max-time", "3600",
		"--speed-limit", "1024", "--speed-time", "20",
		"-A", srcUA, "-H", "Accept-Encoding: identity"}
	if cfg.BackendProxy != "" {
		args = append(args, "-x", cfg.BackendProxy)
	}
	if referer != "" {
		args = append(args, "-e", referer)
	}
	for k, v := range headers {
		if strings.EqualFold(k, "User-Agent") {
			args = append(args, "-A", v)
		} else {
			args = append(args, "-H", k+": "+v)
		}
	}
	args = append(args, "-o", dest, rawURL)
	cmd := exec.Command("curl", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		_ = os.Remove(dest)
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return fmt.Errorf("直链下载失败：%s", firstLine(msg))
		}
		return fmt.Errorf("直链下载失败：%v", err)
	}
	if st, err := os.Stat(dest); err != nil || st.Size() < 1024 {
		return fmt.Errorf("直链下载产物无效")
	}
	return nil
}

// validPrivateSite 私密五源 id 白名单：非法/空返回空（走旧链+探源兜底）。
func validPrivateSite(site string) string {
	if srcByID(site) != nil {
		return site
	}
	return ""
}

// probePrivateSite 旧客户端没传 site 时的兜底：逐个私密源查详情，标题与任务
// 标题一致才认（防 id 跨源撞车下错剧）。查不到返回空，仍走黄果 AI 原链报错。
func probePrivateSite(seriesID, title string) string {
	want := strings.TrimSpace(title)
	if want == "" || seriesID == "" {
		return ""
	}
	for _, provider := range srcProviders {
		if provider.id == "huangguoai" || provider.detail == nil {
			continue
		}
		detail, err := provider.detail(seriesID)
		if err != nil || detail == nil {
			continue
		}
		if strings.TrimSpace(detail.Title) == want {
			log.Printf("[download] 任务未带 site，按标题核验认出私密源 %s（%s）", provider.id, want)
			return provider.id
		}
	}
	return ""
}

// updateTaskLazy 只改内存 + 防抖落盘：下载进度/详情这类高频更新用，
// 状态跃迁（ready/done/failed）仍走 updateTask 同步落盘。
func updateTaskLazy(id string, fn func(*downloadTask)) {
	downloadsStore.mutate(func(d *downloadsData) {
		if t := d.Tasks[id]; t != nil {
			fn(t)
			t.UpdatedAt = nowMs()
		}
	})
}

func taskActive(id string) bool {
	active := false
	withTask(id, func(t *downloadTask) {
		active = t.Status == "downloading" || t.Status == "queued"
	})
	if !active {
		return false
	}
	dlCtrlMu.Lock()
	cancelled := dlCancel[id]
	dlCtrlMu.Unlock()
	return !cancelled
}

// resolveEpisodeMap 一次性拿全集 episode_id 表（原版 runTask 解析链）：
// A. 取流服务 /episodes；B. 详情接口分集（内置签名，无 signer 也能出）；
// C. album_detail（UGC 合集）；D. 按剧名反查 series_id 后再走 A/B/C。
// 返回 index->episodeId 与实际命中的 seriesId（反查命中时与传入不同）。
func resolveEpisodeMap(seriesID, title string, maxIndex int) (map[int]string, string) {
	try := func(sid string) map[int]string {
		if sid == "" {
			return nil
		}
		if eps := episodesFromHGFetch(sid); len(eps) > 0 {
			m := map[int]string{}
			for _, e := range eps {
				if e.Index > 0 && e.ID != "" {
					m[e.Index] = e.ID
				}
			}
			if len(m) > 0 {
				return m
			}
		}
		if eps, _, err := episodeVids(sid); err == nil && len(eps) > 0 {
			m := map[int]string{}
			for _, e := range eps {
				m[e.Index] = e.ID
			}
			return m
		}
		if alb, err := albumInfo(sid); err == nil && len(alb.Vids) > 0 {
			m := map[int]string{}
			for i, vid := range alb.Vids {
				m[i+1] = vid
			}
			return m
		}
		return nil
	}
	if m := try(seriesID); m != nil {
		return m, seriesID
	}
	if title != "" {
		if alt := resolveSeriesByTitle(title, maxIndex); alt != "" && alt != seriesID {
			if m := try(alt); m != nil {
				log.Printf("[download] %s 标题反查 series_id=%s（原 %s）", title, alt, seriesID)
				return m, alt
			}
		}
	}
	return nil, seriesID
}

func runDownload(id string) {
	dlCtrlMu.Lock()
	if runningTasks[id] {
		// 上一轮还在收尾：登记重试，旧轮 defer 退出时自动重排，别把任务卡在 queued
		retryRequested[id] = true
		dlCtrlMu.Unlock()
		return
	}
	runningTasks[id] = true
	delete(retryRequested, id)
	delete(dlCancel, id)
	dlCtrlMu.Unlock()
	defer func() {
		dlCtrlMu.Lock()
		delete(runningTasks, id)
		retry := retryRequested[id]
		delete(retryRequested, id)
		delete(dlCancel, id)
		dlCtrlMu.Unlock()
		if retry {
			go runDownload(id)
		}
	}()

	// 任务开始快照开关：途中拨开关不影响本任务，避免半部转码人为制造混编
	epTranscode := reencodeEnabled() && transcodeHEVCEnabled()
	updateTask(id, func(t *downloadTask) {
		t.Status = "downloading"
		t.Error = ""
		t.Progress.Phase = "downloading"
		t.Progress.Detail = "准备下载"
	})

	var title, seriesID, source, site, dir string
	var total, maxIndex int
	eps := make([]episodeItem, 0)
	withTask(id, func(t *downloadTask) {
		title = t.Title
		seriesID = t.SeriesID
		source = t.Source
		site = t.Site
		dir = taskDir(t)
		total = len(t.Episodes)
		for _, e := range t.Episodes {
			if e != nil {
				eps = append(eps, *e)
				if e.Index > maxIndex {
					maxIndex = e.Index
				}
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
	progress := newDLProgress(id, total)
	webID := seriesID // 网页源保底用手机推来的原始 ID（反查改 seriesId 不影响它）

	// 红果取流解析链（黄果有自己的链路，不走这里）
	epIDs := map[int]string{}
	appVids := false
	if source == "hongguo" {
		// 只要有未完成集就先解析 episode_id 表：客户端直链下载失败后地址会被清掉，
		// 下一轮要靠 episode_id 重新取流换新地址，没有表就只能降级网页源。
		needFetch := false
		for _, e := range eps {
			if !e.OK {
				needFetch = true
				break
			}
		}
		if needFetch {
			var resolved string
			epIDs, resolved = resolveEpisodeMap(seriesID, title, maxIndex)
			seriesID = resolved
			appVids = len(epIDs) > 0
			if appVids {
				mapped := 0
				for _, e := range eps {
					if epIDs[e.Index] != "" {
						mapped++
					}
				}
				log.Printf("[download] %s 取流注入 %d/%d 个 episode_id", title, mapped, total)
				// 新设备先预热一集（退避重试），拿不到也别急，后面每集还会各自重试
				for i := range eps {
					if eps[i].OK || eps[i].URL != "" || epIDs[eps[i].Index] == "" {
						continue
					}
					epID := epIDs[eps[i].Index]
					for wi, wait := range []time.Duration{0, 8, 16, 32, 48} {
						if wait > 0 {
							time.Sleep(wait * time.Second)
						}
						if !taskActive(id) {
							break
						}
						got, err := serialHGFetch(epID, isAlbumVid(epID))
						if err == nil {
							eps[i].AppSource = true
							eps[i].URL = asString(got["url"])
							eps[i].Key = asString(got["key"])
							for _, a := range asSlice(got["altUrls"]) {
								eps[i].AltURLs = append(eps[i].AltURLs, asString(a))
							}
							log.Printf("[download] %s 取流预热成功", title)
							break
						}
						log.Printf("[download] 取流预热第 %d/5 次：%v", wi+1, err)
						if hgInCooldown(isAlbumVid(epID)) {
							break // 已进冷却，再等也只是耗时间，直接走每集流程/网页兜底
						}
					}
					break
				}
			} else {
				log.Printf("[download] %s App 源不可用，将走网页源保底", title)
			}
		}
	}
	// 重启续数：已落盘的 AppSource 标记先灌回计数，重启前下的集不丢数。
	appSource := map[int]bool{}
	for _, e := range eps {
		if e.AppSource {
			appSource[e.Index] = true
		}
	}
	var appSourceMu sync.Mutex

	// 单集一次尝试：取流（App→网页兜底）→ 下载 → 解密 → 逐集转 H.265。
	// 失败清掉地址，下一次尝试重新取流换新 URL（签名地址会过期/被风控）。
	attemptEpisode := func(ep *episodeItem) error {
		idx := ep.Index
		plainFile := filepath.Join(dir, epName(idx))
		encFile := filepath.Join(dir, epEncName(idx))
		referer := ""

		if source == "huangguo" && seriesID != "" {
			// 私密源每集按所属源取址 → 分片/直链 → ffmpeg 封装，一次完成；
			// 不能先走红果 App/网页取流，那条路对私密源取不到地址。
			// site 缺省（旧客户端/旧任务）先按黄果 AI 走，失败再探其余四源
			// （标题核验防下错剧），探中就记回任务，后续集直接按该源下。
			updateTaskLazy(id, func(t *downloadTask) {
				t.Progress.Detail = fmt.Sprintf("第 %d 集处理中", idx)
			})
			if site != "" && site != "huangguoai" {
				if err := privateSiteDownloadEpisode(site, seriesID, idx, dir, plainFile); err != nil {
					return err
				}
			} else if err := huangguoDownloadEpisode(seriesID, idx, dir, plainFile); err != nil {
				if site == "" {
					if probed := probePrivateSite(seriesID, title); probed != "" {
						site = probed
						updateTaskLazy(id, func(t *downloadTask) { t.Site = probed })
						if perr := privateSiteDownloadEpisode(probed, seriesID, idx, dir, plainFile); perr == nil {
							goto privateDone
						} else {
							return perr
						}
					}
				}
				return err
			}
		privateDone:
		} else {
			if ep.URL == "" && source == "hongguo" {
				if epID := epIDs[idx]; epID != "" {
					for _, wait := range []time.Duration{0, 6 * time.Second} {
						if wait > 0 {
							time.Sleep(wait)
						}
						if !taskActive(id) {
							return fmt.Errorf("任务已取消")
						}
						album := isAlbumVid(epID)
						got, err := serialHGFetch(epID, album)
						if err != nil && !album {
							// 普通语义拿不到多半是 UGC 合集：换合集语义再试一次
							if got2, err2 := serialHGFetch(epID, true); err2 == nil {
								got, err = got2, nil
								markAlbumVids([]string{epID})
								resetHGEmptyStreak(false)
							}
						}
						if err == nil {
							ep.URL = asString(got["url"])
							ep.Key = asString(got["key"])
							ep.AltURLs = nil
							for _, a := range asSlice(got["altUrls"]) {
								ep.AltURLs = append(ep.AltURLs, asString(a))
							}
							ep.AppSource = true
							appSourceMu.Lock()
							appSource[idx] = true
							appSourceMu.Unlock()
							updateTaskLazy(id, func(t *downloadTask) {
								if e := findEp(t, idx); e != nil {
									e.AppSource = true
								}
							})
							updateTaskLazy(id, func(t *downloadTask) {
								t.Progress.Detail = fmt.Sprintf("第 %d 集取流 %s", idx, asString(got["quality"]))
							})
							break
						}
						log.Printf("[download] 第 %d 集取流为空，稍后重试: %v", idx, err)
					}
					if ep.URL == "" {
						log.Printf("[download] 第 %d 集取流仍未拿到地址，降级网页源", idx)
					}
				}
				if ep.URL == "" && webID != "" {
					webURL, webReferer, err := fetchWebURL(webID, idx)
					if err != nil {
						return fmt.Errorf("第 %d 集网页源解析失败: %v", idx, err)
					}
					ep.URL = webURL
					ep.Key = ""
					ep.AltURLs = nil
					referer = webReferer
					log.Printf("[download] 第 %d 集网页源保底获取成功", idx)
				}
			}
			if ep.URL == "" {
				return fmt.Errorf("无可用播放地址")
			}
			updateTaskLazy(id, func(t *downloadTask) {
				if e := findEp(t, idx); e != nil {
					e.URL = ep.URL
					e.Key = ep.Key
					e.AltURLs = ep.AltURLs
				}
				t.Progress.Detail = fmt.Sprintf("下载第 %d 集", idx)
			})
			candidates := append([]string{ep.URL}, ep.AltURLs...)
			if err := downloadWithFallback(candidates, encFile, ep.Key, referer,
				func(n int64) { progress.report(idx, n) }); err != nil {
				return err
			}
			if hexKeyRE.MatchString(ep.Key) {
				updateTaskLazy(id, func(t *downloadTask) {
					t.Progress.Detail = fmt.Sprintf("解密第 %d 集", idx)
				})
				if err := decryptFile(encFile, plainFile, ep.Key); err != nil {
					_ = os.Remove(encFile)
					return err
				}
				_ = os.Remove(encFile)
			} else {
				if err := os.Rename(encFile, plainFile); err != nil {
					return err
				}
			}
		}

		// 下载后逐集转 H.265（VEYRA_TRANSCODE_HEVC=0 关）：源站已是 HEVC 跳过，
		// 转完没变小/失败保留原文件。串行队列，不与下载抢 CPU。
		// _ok 在转码完成后才置位：文件先写 .h265.mp4 再替换，提前置位会让
		// 手机拉到还没转完的旧文件。
		if epTranscode {
			updateTaskLazy(id, func(t *downloadTask) {
				t.Progress.Detail = fmt.Sprintf("第 %d 集转码 H.265…", idx)
			})
			queueTranscodeToHevc(plainFile, fmt.Sprintf("第 %d 集", idx))
		}
		if st, err := os.Stat(plainFile); err != nil || st.Size() <= 0 {
			return fmt.Errorf("下载文件为空")
		}
		return nil
	}

	// 下载阶段（多轮自动重试）：每轮只下未成功的，失败集下一轮重新取流；
	// 红果 App 源首轮并发压到 3、重试轮 2（CDN 对同 IP 并发极敏感），
	// 纯网页/黄果源用 DOWNLOAD_CONCURRENCY（默认 10）。
	const autoRetryRounds = 2
	stallRounds := 0
	for round := 0; round <= autoRetryRounds; round++ {
		if !taskActive(id) {
			break
		}
		okBefore := 0
		var queue []int
		for i := range eps {
			if eps[i].OK {
				okBefore++
			} else {
				queue = append(queue, i)
			}
		}
		if len(queue) == 0 {
			break
		}
		limit := dlConcurrency()
		if appVids {
			limit = 3
			if round > 0 {
				limit = 2
			}
			if dlConcurrency() < limit {
				limit = dlConcurrency()
			}
			if limit < 2 {
				limit = 2
			}
		}
		if limit > len(queue) {
			limit = len(queue)
		}
		detail := fmt.Sprintf("下载中（并发 %d 集，共 %d 集待下）", limit, len(queue))
		if round > 0 {
			detail = fmt.Sprintf("自动重试第 %d 轮（剩余 %d 集，并发 %d）", round, len(queue), limit)
		}
		updateTaskLazy(id, func(t *downloadTask) { t.Progress.Detail = detail })

		var nextIdx int64 = -1
		var wg sync.WaitGroup
		for w := 0; w < limit; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for {
					n := int(atomic.AddInt64(&nextIdx, 1))
					if n >= len(queue) || !taskActive(id) {
						return
					}
					ep := &eps[queue[n]]
					idx := ep.Index
					// 单集最多耗 6 分钟：地址全废时别让一集把整个任务拖成永远下不完
					deadline := time.Now().Add(6 * time.Minute)
					for attempt := 0; ; attempt++ {
						err := attemptEpisode(ep)
						if err == nil {
							ep.OK = true
							ep.Failed = false
							ep.Error = ""
							updateTaskLazy(id, func(t *downloadTask) {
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
								t.Progress.Total = total
								pct := done * 100 / total
								if pct > 98 {
									pct = 98
								}
								if pct > t.Progress.Percent {
									t.Progress.Percent = pct
								}
								t.Progress.Detail = fmt.Sprintf("已下载 %d/%d 集", done, total)
							})
							progress.finishEpisode(idx)
							break
						}
						_ = os.Remove(filepath.Join(dir, epEncName(idx)))
						_ = os.Remove(filepath.Join(dir, epName(idx)))
						progress.finishEpisode(idx)
						if !taskActive(id) {
							break
						}
						// 地址可能被 CDN 判过期/取流为空：清掉，下次重新取流换新地址
						ep.URL = ""
						ep.Key = ""
						ep.AltURLs = nil
						if attempt >= 2 || time.Now().After(deadline) {
							ep.Failed = true
							ep.Error = truncateStr(firstLine(err.Error()), 160)
							log.Printf("[download] %s 第 %d 集失败(已重试 2 次): %v", title, idx, err)
							markEpisodeFailed(id, idx, err.Error())
							updateTaskLazy(id, func(t *downloadTask) {
								t.Progress.Detail = fmt.Sprintf("第 %d 集失败：%s（稍后自动补下）",
									idx, truncateStr(firstLine(err.Error()), 40))
							})
							break
						}
						// 退避 1s / 2s：连着打会被 CDN 直接掐连接
						time.Sleep(time.Duration(1<<attempt) * time.Second)
					}
				}
			}()
		}
		wg.Wait()

		okNow := 0
		for i := range eps {
			if eps[i].OK {
				okNow++
			}
		}
		if total-okNow == 0 || round >= autoRetryRounds {
			break
		}
		if okNow == okBefore {
			stallRounds++
			if stallRounds >= 2 {
				log.Printf("[download] %s 连续 %d 轮没有任何进展，停止自动重试（剩余失败集可手动重试）", title, stallRounds)
				break
			}
			time.Sleep(3 * time.Second) // 一点进展都没有：先晾源站几秒
		} else {
			stallRounds = 0
		}
	}

	cleanEncFiles(dir)

	// 用户在下载途中点了「重试失败集」：这一轮先停，defer 里重新排队只补没下的集
	dlCtrlMu.Lock()
	retry := retryRequested[id]
	dlCtrlMu.Unlock()
	if retry {
		updateTask(id, func(t *downloadTask) {
			t.Status = "queued"
			t.Error = ""
			t.Progress.Phase = "queued"
			t.Progress.Detail = "排队重试失败集"
		})
		return
	}
	// 任务已被删除：记录不存在，下面 updateTask 自然 no-op
	exists := false
	withTask(id, func(t *downloadTask) { exists = true })
	if !exists {
		return
	}

	// 以分集成功标记重建失败清单（并发被打断时 catch 记录会漏）
	okCount := 0
	for i := range eps {
		if eps[i].OK {
			okCount++
		}
	}
	failedCount := total - okCount
	appCount := len(appSource)
	sourceNote := "（网页源）"
	if source == "huangguo" {
		sourceNote = "（黄果源）"
	} else if appVids {
		sourceNote = fmt.Sprintf("（红果 App 源 %d/%d 集）", appCount, total)
	}
	autoMerge, autoMergeKeep := false, true
	signerHint := ""
	if source == "hongguo" && !appVids {
		signerHint = "；没有拿到分集列表，请确认 docker-compose.yml 里配了 HG_SIGNER 并启动了 hongguo-signer"
	}
	updateTask(id, func(t *downloadTask) {
		// 把本轮每集状态写回（OK/Failed/Error/地址），失败清单按真实集号重建
		prevErr := map[int]string{}
		for _, f := range t.FailedEpisodes {
			prevErr[f.Index] = f.Error
		}
		t.FailedEpisodes = []failedEpisode{}
		for i := range eps {
			if e := findEp(t, eps[i].Index); e != nil {
				e.OK = eps[i].OK
				e.Failed = eps[i].Failed
				e.Error = eps[i].Error
				if eps[i].AppSource {
					e.AppSource = true
				}
				if eps[i].URL != "" {
					e.URL = eps[i].URL
					e.Key = eps[i].Key
					e.AltURLs = eps[i].AltURLs
				}
			}
			if !eps[i].OK {
				msg := eps[i].Error
				if msg == "" {
					msg = prevErr[eps[i].Index]
				}
				if msg == "" {
					msg = "未下载完成"
				}
				t.FailedEpisodes = append(t.FailedEpisodes, failedEpisode{Index: eps[i].Index, Error: msg})
			}
		}
		// 手动合并：下载完成后保留分集，等用户点「合并」（原版 status=ready）
		t.Status = "ready"
		if failedCount > 0 {
			var nums []string
			for i, f := range t.FailedEpisodes {
				if i >= 10 {
					break
				}
				nums = append(nums, fmt.Sprintf("第%d集", f.Index))
			}
			more := ""
			if failedCount > 10 {
				more = " 等"
			}
			why := "未知原因"
			if len(t.FailedEpisodes) > 0 {
				why = truncateStr(firstLine(t.FailedEpisodes[0].Error), 80)
			}
			t.Error = fmt.Sprintf("%d 集失败：%s%s（%s）。点「重试失败集」只补这几集，已下好的不动",
				failedCount, strings.Join(nums, "、"), more, why)
			t.Progress = taskProgress{Phase: "ready", Episode: okCount, Total: total, Percent: 100,
				Detail: fmt.Sprintf("已下载 %d/%d 集，失败 %d 集%s，可重试失败集或先合并成功部分%s",
					okCount, total, failedCount, sourceNote, signerHint)}
		} else {
			t.Error = ""
			t.Progress = taskProgress{Phase: "ready", Episode: okCount, Total: total, Percent: 100,
				Detail: fmt.Sprintf("已下载 %d/%d 集%s，待合并", okCount, total, sourceNote)}
			if t.MergeAfterDownload {
				// 374 勾了「下载完合并」：全集成功才自动合并，
				// 有失败集停在 ready 等重试，不合半成品。
				autoMerge = true
				if t.KeepEpisodes != nil {
					autoMergeKeep = *t.KeepEpisodes
				} else {
					autoMergeKeep = !t.DeleteEpisodesAfterMerge
				}
				t.Progress.Detail = fmt.Sprintf("已下载 %d/%d 集%s，自动合并中", okCount, total, sourceNote)
			}
		}
	})
	if autoMerge {
		go mergeAsync(id, autoMergeKeep)
	}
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

// collectEpisodeFiles 扫描目录里已下载的全部分集，按真实集号升序。
// 为什么扫目录而不是用 task.episodes：用户是分批下的（今天 1/3/5/7，明天 2/4/6/8），
// 第二次点合并必须把上一批的集一起合进去，只认本次任务的 episodes 会丢集。
func collectEpisodeFiles(dir string, localImport bool, title string) (indices []int, files []string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, nil
	}
	type found struct {
		index int
		file  string
		size  int64
	}
	byIndex := map[int]found{}
	epRE := regexp.MustCompile(`^第(\d+)集\.mp4$`)
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		lower := strings.ToLower(e.Name())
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
		index := 0
		if localImport {
			// 本地导入按真实文件名解析集号，跳过合并产物本身
			if strings.TrimSuffix(e.Name(), filepath.Ext(e.Name())) == title {
				continue
			}
			index = parseLocalEpisodeIndex(e.Name())
		} else {
			m := epRE.FindStringSubmatch(e.Name())
			if m == nil {
				continue
			}
			index, _ = strconv.Atoi(m[1])
		}
		if index <= 0 {
			continue
		}
		full := filepath.Join(dir, e.Name())
		st, serr := os.Stat(full)
		if serr != nil || st.Size() <= 0 {
			continue
		}
		if old, ok := byIndex[index]; !ok || st.Size() > old.size {
			byIndex[index] = found{index: index, file: full, size: st.Size()}
		}
	}
	var list []found
	for _, f := range byIndex {
		list = append(list, f)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].index < list[j].index })
	for _, f := range list {
		indices = append(indices, f.index)
		files = append(files, f.file)
	}
	return indices, files
}

func mergeAsync(id string, keep bool) {
	// 同任务上一轮（下载收尾/合并）还在跑时等它退出再合，别直接返回把状态卡在 merging；
	// 等完发现已经合并完成（并发点了两次）就不再重复合。
	for {
		dlCtrlMu.Lock()
		running := runningTasks[id]
		if !running {
			runningTasks[id] = true
		}
		dlCtrlMu.Unlock()
		if !running {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	alreadyDone := false
	withTask(id, func(t *downloadTask) {
		alreadyDone = t.Status == "done" && t.Output != ""
		if alreadyDone {
			if _, err := os.Stat(t.Output); err != nil {
				alreadyDone = false
			}
		}
	})
	if alreadyDone {
		dlCtrlMu.Lock()
		delete(runningTasks, id)
		dlCtrlMu.Unlock()
		return
	}
	defer func() {
		dlCtrlMu.Lock()
		delete(runningTasks, id)
		dlCtrlMu.Unlock()
	}()

	var dir, out, title string
	taskTotal := 0
	localImport := false
	withTask(id, func(t *downloadTask) {
		dir = taskDir(t)
		title = t.Title
		out = filepath.Join(dir, sanitizeName(t.Title)+".mp4")
		localImport = t.LocalImport
		taskTotal = len(t.Episodes)
	})
	// 以目录里实际存在的分集为准（含以前批次下载的），缺集不阻断，只提示。
	indices, files := collectEpisodeFiles(dir, localImport, title)
	if len(files) == 0 {
		failMerge(id, "没有可合并的分集文件")
		return
	}
	maxIdx := indices[len(indices)-1]
	have := map[int]bool{}
	for _, i := range indices {
		have[i] = true
	}
	var missing []int
	for i := 1; i <= maxIdx; i++ {
		if !have[i] {
			missing = append(missing, i)
		}
	}
	missingText := ""
	if len(missing) > 0 {
		var shown []string
		for i, m := range missing {
			if i >= 6 {
				break
			}
			shown = append(shown, strconv.Itoa(m))
		}
		missingText = "，缺第 " + strings.Join(shown, "、") + " 集"
		if len(missing) > 6 {
			missingText = fmt.Sprintf("，缺第 %s 等 %d 集", strings.Join(shown, "、"), len(missing))
		}
		log.Printf("[merge] %s 缺集不合并：%v（共 %d 集）", title, missing, len(files))
	}
	// 重新合并同一部剧：先删旧成片，避免 ffmpeg 在已有文件上残留旧 moov
	_ = os.Remove(out)
	updateTask(id, func(t *downloadTask) {
		t.Status = "merging"
		t.Error = ""
		t.Progress.Phase = "merging"
		t.Progress.Percent = 0
		t.Progress.Episode = len(files)
		t.Progress.Total = taskTotal
		if len(files) > taskTotal {
			t.Progress.Total = len(files)
		}
		t.Progress.Detail = fmt.Sprintf("开始合并（目录内 %d 集，第 1~%d 集%s）", len(files), maxIdx, missingText)
	})
	// 合并对照原版 Node mergeEpisodes：逐集 probe、多数派计划、AAC profile
	// 混拼治理、整轨重编码、产物校验（见 merge.go）。旧版裸 concat -c copy
	// 在 LC/HE-AAC 混拼时声音乱码，已弃用。
	reencode := reencodeEnabled()
	mergeOutcome, mergeErr := mergeEpisodesGo(dir, files, out, reencode, func(pct int, detail string) {
		if pct < 0 {
			pct = 0
		}
		if pct > 98 {
			pct = 98
		}
		updateTaskLazy(id, func(t *downloadTask) {
			t.Progress.Phase = "merging"
			if pct > t.Progress.Percent {
				t.Progress.Percent = pct
			}
			t.Progress.Detail = detail
		})
	})
	if mergeErr != nil {
		failMerge(id, mergeErr.Error())
		return
	}
	// 清理分集与中间文件：保留还是删除分集由点合并时的选择决定（选择已
	// 持久化到任务，中断重触发不丢；从未选过用 VEYRA_KEEP_EPISODES 默认）。
	// 本地导入任务目录里全是用户原始片源，一个都不能删，只清中间目录。
	if localImport {
		log.Printf("[merge] 本地导入任务，合并后保留原始分集，只清中间文件")
	} else if keep {
		log.Printf("[merge] 合并完成，按选择保留分集")
	} else {
		log.Printf("[merge] 合并完成，按选择删除分集")
	}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, e := range entries {
			name := e.Name()
			if name == filepath.Base(out) {
				continue
			}
			full := filepath.Join(dir, name)
			if localImport {
				if name == ".merge-work" || strings.HasSuffix(name, ".ffconcat") {
					_ = os.RemoveAll(full)
				}
				continue
			}
			episodeFile := strings.HasSuffix(name, ".mp4") || strings.HasSuffix(name, ".enc")
			if episodeFile && keep {
				continue
			}
			if episodeFile || name == ".merge-work" || strings.HasSuffix(name, ".ffconcat") {
				_ = os.RemoveAll(full)
			}
		}
	}
	// 对照原版 mergeTask：合并产物统一转 H.265 省空间（VEYRA_MERGE_H265=0 关），
	// 已是 HEVC 或转完没变小自动保留原文件，失败不影响已合并成片。
	h265Note := ""
	if !reencode {
		// 关重新编码：保留源编码；混编对齐转了几集在详情里明说，不静默
		h265Note = "；已关闭重新编码，保留源编码"
		if mergeOutcome != nil && (mergeOutcome.videoTranscoded > 0 || mergeOutcome.audioTranscoded > 0) {
			h265Note += fmt.Sprintf("（%d 集视频、%d 集音频因参数不一致转码对齐）",
				mergeOutcome.videoTranscoded, mergeOutcome.audioTranscoded)
		}
		if mergeOutcome != nil && len(mergeOutcome.notes) > 0 {
			h265Note += "；" + strings.Join(mergeOutcome.notes, "；")
		}
	} else if mergeH265 {
		updateTaskLazy(id, func(t *downloadTask) {
			t.Progress.Phase = "merging"
			t.Progress.Percent = 98
			t.Progress.Detail = "合并产物转 H.265（省空间，可能几分钟）"
		})
		if transcodeToHevc(out, "合并成片") {
			h265Note = "；成片已转 H.265"
		} else {
			h265Note = "；成片保持原编码"
		}
	}
	total := taskTotal
	if len(files) > total {
		total = len(files)
	}
	updateTask(id, func(t *downloadTask) {
		t.Status = "done"
		t.Output = out
		t.Error = ""
		t.Progress = taskProgress{Phase: "done", Episode: len(files), Total: total, Percent: 100,
			Detail: fmt.Sprintf("完成（%d 集%s）%s", len(files), missingText, h265Note)}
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
	configured := "本地合并"
	if cfg.loaded && cfg.LocalMergeDir != "" {
		configured = cfg.LocalMergeDir
	} else if v := os.Getenv("VEYRA_LOCAL_MERGE_DIR"); v != "" {
		configured = v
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
			updateTaskLazy(id, func(t *downloadTask) {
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
	// 清理失效的旧本地导入任务（目录已不存在/旧版 id）：只删任务记录，
	// 绝不删用户放进来的原文件。
	var staleIDs []string
	downloadsStore.view(func(d *downloadsData) {
		for taskID, t := range d.Tasks {
			if t == nil || !t.LocalImport {
				continue
			}
			if strings.HasPrefix(taskID, "localdir_") && t.LocalDir != "" {
				if _, err := os.Stat(t.LocalDir); err == nil {
					continue
				}
			}
			staleIDs = append(staleIDs, taskID)
		}
	})
	purged := len(staleIDs)
	if purged > 0 {
		_ = downloadsStore.update(func(d *downloadsData) error {
			for _, taskID := range staleIDs {
				delete(d.Tasks, taskID)
			}
			return nil
		})
	}
	if purged > 0 {
		log.Printf("[download] 已清理 %d 个失效的旧本地任务", purged)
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
	mergeAfter, _ := body["mergeAfterDownload"].(bool)
	deleteAfterMerge, _ := body["deleteEpisodesAfterMerge"].(bool)
	if !mergeAfter {
		deleteAfterMerge = false
	}
	if kind == "storage" {
		// 远程服务器不给合并勾选（内部合并后上传，不带用户选择）
		mergeAfter, deleteAfterMerge = false, false
	}
	payload := map[string]any{"source": source, "site": asString(body["site"]), "title": title, "seriesId": seriesID, "cover": cover, "episodes": epsAny,
		"mergeAfterDownload": mergeAfter, "deleteEpisodesAfterMerge": deleteAfterMerge,
		"keepEpisodes": !deleteAfterMerge}

	switch kind {
	case "device":
		deviceID := asString(target["deviceId"])
		dev, err := pickDownloadDevice(userID, deviceID)
		if err != nil {
			return nil, err
		}
		if dev.Platform == "ios" {
			// iOS 没有合并功能，不给合并勾选：指令不带自动合并
			payload["mergeAfterDownload"] = false
			payload["deleteEpisodesAfterMerge"] = false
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
			"source": source, "site": asString(body["site"]), "title": title, "seriesId": seriesID, "cover": cover,
			"episodes": epsAny, "remote": remotePayload(rec, aux), "remoteName": rec.Name,
			"mergeAfterDownload": false, "deleteEpisodesAfterMerge": false,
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
	// 375 预约下载等待上线也进我的下载（合成卡片，上线后真实任务接替）
	items = append(reservationPendingDownloadTasks(actor.Owner), items...)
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
	dlCtrlMu.Lock()
	dlCancel[id] = true
	dlCtrlMu.Unlock()
	var dir, output string
	var local bool
	withTask(id, func(t *downloadTask) { dir = taskDir(t); output = t.Output; local = t.LocalImport })
	_ = downloadsStore.update(func(d *downloadsData) error { delete(d.Tasks, id); return nil })
	if !local && dir != "" {
		_ = os.RemoveAll(dir)
	}
	if output != "" {
		removeAppleCacheFor(output)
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

// appleTagFix 存量合并成品的视频标签是 hev1/avc3（旧合并参数），
// 苹果 AVPlayer 不认这种 in-band 参数标签：有声音、进度走、画面黑
// （Gy 2026-12-21 iOS 真机，安卓宽容所以一直能播）。新合并已改
// hvc1/avc1；存量文件下发前检测 moov 里的标签，命中就 -c copy
// 换标签 remux 一份缓存（不重编码、几秒），之后直接发缓存，
// 不用删任务重合。检测/remux 失败就发原文件，不比现在更差。
var appleFixLocks sync.Map // cachePath -> *sync.Mutex

func appleIncompatibleTag(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	var off int64
	head := make([]byte, 16)
	for {
		if _, err := f.ReadAt(head[:8], off); err != nil {
			return ""
		}
		size := int64(uint32(head[0])<<24 | uint32(head[1])<<16 |
			uint32(head[2])<<8 | uint32(head[3]))
		typ := string(head[4:8])
		hdr := int64(8)
		if size == 1 { // largesize
			if _, err := f.ReadAt(head[8:16], off+8); err != nil {
				return ""
			}
			size = 0
			for _, b := range head[8:16] {
				size = size<<8 | int64(b)
			}
			hdr = 16
		} else if size == 0 { // 到文件尾
			if st, err := f.Stat(); err == nil {
				size = st.Size() - off
			}
		}
		if size < hdr {
			return ""
		}
		if typ == "moov" {
			n := size - hdr
			if n > 64<<20 {
				n = 64 << 20
			}
			buf := make([]byte, n)
			if _, err := f.ReadAt(buf, off+hdr); err != nil {
				return ""
			}
			if bytes.Contains(buf, []byte("hev1")) {
				return "hvc1"
			}
			if bytes.Contains(buf, []byte("avc3")) {
				return "avc1"
			}
			return ""
		}
		off += size
	}
}

// appleTagCacheDir 标签缓存集中放数据目录，不进用户下载/本地导入目录
// （本地导入的 taskDir 是用户自己的目录，缓存副本不该堆在那儿）。
func appleTagCacheDir() string {
	return filepath.Join(cfg.DataDir, "apple-tag-cache")
}

// pruneAppleCacheVariants 同一源文件只留当前一份标签缓存：
// 源文件变了 hash 就变，旧 hash 副本删掉，不堆积。
func pruneAppleCacheVariants(cacheDir, base, keep string) {
	entries, err := os.ReadDir(cacheDir)
	if err != nil {
		return
	}
	prefix := base + ".apple-"
	for _, e := range entries {
		if e.IsDir() || e.Name() == keep {
			continue
		}
		if strings.HasPrefix(e.Name(), prefix) &&
			strings.HasSuffix(e.Name(), ".mp4") {
			_ = os.Remove(filepath.Join(cacheDir, e.Name()))
		}
	}
}

// removeAppleCacheFor 删任务时连带清该文件名的标签缓存（可再生，不动原文件）。
func removeAppleCacheFor(src string) {
	if src == "" {
		return
	}
	base := strings.TrimSuffix(filepath.Base(src), filepath.Ext(src))
	pruneAppleCacheVariants(appleTagCacheDir(), base, "")
}

// applePlayableFile 返回可直接 ServeFile 的路径：标签兼容发原文件，
// hev1/avc3 发换标签后的缓存副本（cacheDir 内，源文件更新则重做，旧份删）。
func applePlayableFile(src, cacheDir string) string {
	if !strings.HasSuffix(strings.ToLower(src), ".mp4") {
		return src
	}
	tag := appleIncompatibleTag(src)
	if tag == "" {
		return src
	}
	st, err := os.Stat(src)
	if err != nil {
		return src
	}
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%d|%d",
		src, st.Size(), st.ModTime().UnixNano())))
	base := strings.TrimSuffix(filepath.Base(src), filepath.Ext(src))
	cache := filepath.Join(cacheDir,
		base+".apple-"+hex.EncodeToString(sum[:4])+".mp4")
	muAny, _ := appleFixLocks.LoadOrStore(cache, &sync.Mutex{})
	mu := muAny.(*sync.Mutex)
	mu.Lock()
	defer mu.Unlock()
	if cst, err := os.Stat(cache); err == nil && cst.Size() > 0 &&
		!cst.ModTime().Before(st.ModTime()) {
		pruneAppleCacheVariants(cacheDir, base, filepath.Base(cache))
		return cache
	}
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return src
	}
	tmp := cache + ".tmp.mp4"
	_ = os.Remove(tmp)
	_, stderr, err := runCaptureTimeout(10*time.Minute, "ffmpeg",
		"-v", "error", "-nostdin", "-i", src,
		"-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
		"-tag:v", tag, "-movflags", "+faststart", "-y", tmp)
	if err != nil {
		log.Printf("[download] 苹果标签修复失败 %s: %v %s", src, err, stderr)
		_ = os.Remove(tmp)
		return src
	}
	if err := os.Rename(tmp, cache); err != nil {
		_ = os.Remove(tmp)
		return src
	}
	pruneAppleCacheVariants(cacheDir, base, filepath.Base(cache))
	log.Printf("[download] 苹果标签修复 %s -> %s (%s)", src, cache, tag)
	return cache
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
				http.ServeFile(c.W, c.R,
					applePlayableFile(tCopy.Output, appleTagCacheDir()))
				return
			}
		}
		dir := taskDir(&tCopy)
		for _, name := range readDirNames(dir) {
			if strings.HasSuffix(name, ".mp4") && !epFileRE.MatchString(name) &&
				!strings.Contains(name, ".apple-") {
				http.ServeFile(c.W, c.R,
					applePlayableFile(filepath.Join(dir, name), appleTagCacheDir()))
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
	http.ServeFile(c.W, c.R, applePlayableFile(p, appleTagCacheDir()))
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
	// keepEpisodes：客户端弹窗里选的「合并后是否删除分集」。传了就存到任务上
	// 持久化；不传先用任务上存的选择（中断重触发/重试不丢用户选择），
	// 从未选过才用服务端默认（VEYRA_KEEP_EPISODES，默认保留）。
	keep := keepEpisodesDefault()
	keepSource := "服务端默认"
	withTask(id, func(t *downloadTask) {
		if t.KeepEpisodes != nil {
			keep = *t.KeepEpisodes
			keepSource = "任务上次选择"
		}
	})
	keepChosen := false
	if v, ok := body["keepEpisodes"]; ok {
		if b, ok := v.(bool); ok {
			keep = b
			keepChosen = true
			keepSource = "本次选择"
		}
	}
	if keep {
		log.Printf("[merge] 任务 %s 本次合并后保留分集（%s）", id, keepSource)
	} else {
		log.Printf("[merge] 任务 %s 本次合并后删除分集（%s）", id, keepSource)
	}
	updateTask(id, func(t *downloadTask) {
		if keepChosen {
			k := keep
			t.KeepEpisodes = &k
		}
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
		// 正在下载时也能点：叫停这一轮（worker 在集/尝试边界检查），
		// 等它退出后 defer 自动重排，只补没下的集。
		dlCtrlMu.Lock()
		retryRequested[id] = true
		dlCancel[id] = true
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
				// 清掉旧取流地址：签名 URL 会过期/被风控，重试必须重新取流换新地址。
				e.URL = ""
				e.Key = ""
				e.AltURLs = nil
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

func ffmpegConcatCopy(listPath, out string) error {
	cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", out)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("%s", msg)
	}
	return nil
}

func probeVideoSize(file string) (int, int) {
	out, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0",
		"-show_entries", "stream=width,height", "-of", "csv=p=0", file).Output()
	if err != nil {
		return 720, 1280
	}
	parts := strings.Split(strings.TrimSpace(string(out)), ",")
	if len(parts) != 2 {
		return 720, 1280
	}
	w, _ := strconv.Atoi(strings.TrimSpace(parts[0]))
	h, _ := strconv.Atoi(strings.TrimSpace(parts[1]))
	if w <= 0 || h <= 0 {
		return 720, 1280
	}
	return w - w%2, h - h%2
}

// mergeWithNormalize 逐集转 H.264/AAC、统一到首集分辨率（等比缩放+黑边补齐）、
// 30fps/yuv420p，再 concat copy。慢但编码不一致也能拼。
func mergeWithNormalize(dir string, files []string, out string) error {
	w, h := probeVideoSize(files[0])
	tmpDir, err := os.MkdirTemp(dir, ".merge-norm-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)
	segs := make([]string, 0, len(files))
	vf := fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p", w, h, w, h)
	for i, f := range files {
		seg := filepath.Join(tmpDir, fmt.Sprintf("seg%04d.mp4", i))
		cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error", "-i", f,
			"-vf", vf, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
			"-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
			"-video_track_timescale", "90000", seg)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = err.Error()
			}
			return fmt.Errorf("转码归一化失败（第 %d 个文件）: %s", i+1, msg)
		}
		segs = append(segs, seg)
	}
	listPath := filepath.Join(tmpDir, "list.txt")
	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	for _, f := range segs {
		ff := strings.ReplaceAll(filepath.ToSlash(f), "'", `'\''`)
		b.WriteString("file '" + ff + "'\n")
	}
	if err := os.WriteFile(listPath, []byte(b.String()), 0o644); err != nil {
		return err
	}
	return ffmpegConcatCopy(listPath, out)
}
