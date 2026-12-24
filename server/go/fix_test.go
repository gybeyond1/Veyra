package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestSettingsDefaultsMerge(t *testing.T) {
	dir := t.TempDir()
	cfg.DataDir = dir
	// 存量只有部分字段：registerOpen 缺失应保留默认 true，渠道只关 ios 其余默认开
	os.WriteFile(filepath.Join(dir, "settings.json"),
		[]byte(`{"backendProxy":"http://127.0.0.1:7890","downloadChannels":{"ios":false}}`), 0o644)
	s := newStore[settingsData]("settings.json", settingsData{
		RegisterOpen: true, DownloadChannels: defaultDownloadChannels(),
	})
	got := s.get()
	if !got.RegisterOpen {
		t.Fatal("registerOpen 缺失被读成 false")
	}
	normalizeSettings(&got)
	if len(got.DownloadChannels) != 5 || got.DownloadChannels["ios"] || !got.DownloadChannels["android"] {
		t.Fatalf("渠道默认合并错: %v", got.DownloadChannels)
	}
}

func TestStoreCorruptBackup(t *testing.T) {
	dir := t.TempDir()
	cfg.DataDir = dir
	os.WriteFile(filepath.Join(dir, "users.json"), []byte("{坏掉的"), 0o644)
	s := newStore[map[string]*userRecord]("users.json", map[string]*userRecord{})
	if len(s.get()) != 0 {
		t.Fatal("损坏文件应以默认值启动")
	}
	entries, _ := os.ReadDir(dir)
	found := false
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "users.json.corrupt-") {
			found = true
		}
	}
	if !found {
		t.Fatal("损坏文件未留档")
	}
}

func TestLegacyStoragesMigration(t *testing.T) {
	dir := t.TempDir()
	cfg.DataDir = dir
	legacy := `{"items":[{"id":"s_1","userId":"u1","name":"NAS","type":"webdav","host":"nas.local","port":5005,"secure":false,"user":"gy","pass":"secret","share":"","path":"/剧","cleanup":true,"address":"http://nas.local:5005/剧","localId":"l1","deviceId":"d1","deviceName":"手机","updatedAt":123},
	{"id":"d_x_l2","userId":"u1","name":"共享","type":"smb","host":"192.168.1.2","port":445,"secure":false,"user":"gy","pass":"p2","share":"video","path":"","cleanup":false,"localId":"l2","deviceId":"d1","deviceName":"手机","updatedAt":456}]}`
	os.WriteFile(filepath.Join(dir, "storages.json"), []byte(legacy), 0o644)
	migrateLegacyStorages()
	st := newStore[storagesData]("storages.json", storagesData{Storages: map[string]*storageRecord{}})
	if len(st.get().Storages) != 2 {
		t.Fatalf("迁移条数错: %v", st.get().Storages)
	}
	rec := st.get().Storages["s_1"]
	if rec == nil || rec.Username != "gy" || rec.Password != "secret" || rec.URL == "" {
		t.Fatalf("迁移记录错: %+v", rec)
	}
	aux := newStore[map[string]*storageAux]("storage-aux.json", map[string]*storageAux{})
	if a := aux.get()["d_x_l2"]; a == nil || a.Host != "192.168.1.2" || a.Share != "video" || a.LocalID != "l2" {
		t.Fatalf("aux 迁移错: %+v", a)
	}
	if _, err := os.Stat(filepath.Join(dir, "storages.json.node-backup")); err != nil {
		t.Fatal("Node 原文件未留档")
	}
	// 幂等：再跑一次不丢
	migrateLegacyStorages()
	st2 := newStore[storagesData]("storages.json", storagesData{Storages: map[string]*storageRecord{}})
	if len(st2.get().Storages) != 2 {
		t.Fatal("二次迁移丢数据")
	}
}

func TestMergeNormalizeFallback(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("无 ffmpeg")
	}
	dir := t.TempDir()
	mk := func(name, size string) string {
		p := filepath.Join(dir, name)
		cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error",
			"-f", "lavfi", "-i", "testsrc=size="+size+":rate=30:duration=1",
			"-f", "lavfi", "-i", "sine=frequency=440:duration=1",
			"-c:v", "libx264", "-c:a", "aac", "-shortest", p)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("造样片失败: %v %s", err, out)
		}
		return p
	}
	f1 := mk("a.mp4", "720x1280")
	f2 := mk("b.mp4", "640x480") // 分辨率不一致，-c copy 拼不了
	out := filepath.Join(dir, "out.mp4")
	if err := mergeWithNormalize(dir, []string{f1, f2}, out); err != nil {
		t.Fatalf("归一化合并失败: %v", err)
	}
	if st, err := os.Stat(out); err != nil || st.Size() == 0 {
		t.Fatal("合并产物为空")
	}
}

func TestCurlStreamRelativeRedirect(t *testing.T) {
	// 本地源站：相对重定向 + 1MB 正文，验证流式转发与相对 Location 解析
	src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redir" {
			http.Redirect(w, r, "/file", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		w.Write(make([]byte, 1<<20))
	}))
	defer src.Close()
	req := httptest.NewRequest("GET", src.URL+"/redir", nil)
	rec := httptest.NewRecorder()
	err := curlStream(rec, req, src.URL+"/redir", fetchOptions{Guard: false, Redirects: 5})
	if err != nil {
		t.Fatalf("curlStream 失败: %v", err)
	}
	if rec.Code != 200 || rec.Body.Len() != 1<<20 {
		t.Fatalf("流式转发错: code=%d bytes=%d", rec.Code, rec.Body.Len())
	}
}

func TestRouterEmbeddedParam(t *testing.T) {
	r := newRouter()
	r.GET("/login-poster-:n.jpg", func(c *Ctx) {})
	h, params := r.match("GET", "/login-poster-3.jpg")
	if h == nil || params["n"] != "3" {
		t.Fatalf("embedded param match failed: %v %v", h, params)
	}
}

func TestAsSliceTyped(t *testing.T) {
	in := []map[string]any{{"title": "a"}, {"title": "b"}}
	out := cgCardSlice(in)
	if len(out) != 2 || out[1]["title"] != "b" {
		t.Fatalf("typed slice swallowed: %v", out)
	}
}

func TestSearchCoverFill(t *testing.T) {
	// 未上线项上游不给封面：同系列已上线季借封面；无关剧不借
	items := []map[string]any{
		{"id": "1", "title": "聚宝仙盆之杂灵根才是真BOSS逆命归来", "cover": "", "upcoming": true},
		{"id": "2", "title": "聚宝仙盆之杂灵根才是真BOSS第十八季", "cover": "https://img.example/a.jpg", "episodeCount": int64(200)},
		{"id": "3", "title": "王敦的修仙系统", "cover": ""},
		{"id": "4", "title": "闪婚老公动了心2", "cover": "", "upcoming": true},
		{"id": "5", "title": "闪婚老公动了心", "cover": "https://img.example/b.jpg", "episodeCount": int64(84)},
	}
	cgFillMissingCovers(items)
	if items[0]["cover"] != "https://img.example/a.jpg" {
		t.Fatalf("未上线同系列未借到封面: %v", items[0]["cover"])
	}
	if items[2]["cover"] != "" {
		t.Fatalf("无关剧不应借封面: %v", items[2]["cover"])
	}
	if items[3]["cover"] != "https://img.example/b.jpg" {
		t.Fatalf("续作未上线未借到封面: %v", items[3]["cover"])
	}
	// 同 id 多路合并：先入无封面、后到带封面须补齐
	dst := map[string]any{"id": "9", "title": "x", "cover": "", "badge": "待上线"}
	cgMergeSearchItem(dst, map[string]any{"id": "9", "cover": "https://img.example/c.jpg", "badge": "全 10 集"})
	if dst["cover"] != "https://img.example/c.jpg" || dst["badge"] != "待上线" {
		t.Fatalf("同 id 合并错: %v", dst)
	}
}

// 331：安卓只发固定名一个 APK、Linux 只发 deb 的资产匹配口径。
func TestUpdateAssetNames331(t *testing.T) {
	if got := updFileName("android", "0.31.331"); got != "Veyra-Android-TV-Pad.apk" {
		t.Fatalf("android 资产名应为固定名，得到 %s", got)
	}
	if got := updLocalFileName("android", "0.31.331"); got != "Veyra-Android-TV-Pad-0.31.331.apk" {
		t.Fatalf("android 本地缓存名应带版本号，得到 %s", got)
	}
	if got := updFileName("linux", "0.31.331"); got != "Veyra-Linux-0.31.331.deb" {
		t.Fatalf("linux 应只发 deb，得到 %s", got)
	}
	if got := updFileName("linux-arm64", "0.31.331"); got != "Veyra-Linux-0.31.331-arm64.deb" {
		t.Fatalf("linux-arm64 应只发 deb，得到 %s", got)
	}
	assets := []updAsset{
		{Name: "Veyra-Android-TV-Pad.apk"},
		{Name: "Veyra-Linux-0.31.331.deb"},
		{Name: "Veyra-Linux-0.31.331-arm64.deb"},
		{Name: "Veyra-Linux-0.31.331.AppImage"},
		{Name: "Veyra-Desktop-0.31.331.exe"},
		{Name: "Veyra-iOS-0.31.331.ipa"},
	}
	if a := updPickAsset("android", "0.31.331", assets); a == nil || a.Name != "Veyra-Android-TV-Pad.apk" {
		t.Fatalf("android 应挑固定名 APK，得到 %+v", a)
	}
	if a := updPickAsset("linux", "0.31.331", assets); a == nil || a.Name != "Veyra-Linux-0.31.331.deb" {
		t.Fatalf("linux 应挑 x64 deb，得到 %+v", a)
	}
	if a := updPickAsset("linux-arm64", "0.31.331", assets); a == nil || a.Name != "Veyra-Linux-0.31.331-arm64.deb" {
		t.Fatalf("linux-arm64 应挑 arm64 deb，得到 %+v", a)
	}
	if updMatchesChannel("linux", "Veyra-Linux-0.31.331.AppImage") ||
		updClientMatches("linux", "Veyra-Linux-0.31.331.AppImage", "appimage") {
		t.Fatal("AppImage 不应再被 linux 渠道匹配")
	}
	if !updClientMatches("linux", "Veyra-Linux-0.31.331.deb", "appimage") {
		t.Fatal("format=appimage 旧链接应落到 deb")
	}
	if !updFileRE.MatchString("Veyra-Android-TV-Pad.apk") ||
		!updFileRE.MatchString("Veyra-Android-TV-Pad-0.31.331.apk") ||
		!updFileRE.MatchString("Veyra-Linux-0.31.331-arm64.deb") ||
		updFileRE.MatchString("Veyra-Linux-0.31.331.AppImage") {
		t.Fatal("白名单正则口径不对（固定名/deb 放行、AppImage 挡下）")
	}
	if !updHasApks(assets, "0.31.331") {
		t.Fatal("固定名 APK 在场时 updHasApks 应为 true")
	}
}
