package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// LC 与 HE-AAC 混拼回归：旧版裸 concat -c copy 沿用首集 extradata，
// HE 集被按 LC 解码满耳噪音。原版逻辑应把偏离集转 aac_low 并整轨重编码。
func TestMergeMixedAacProfiles(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	dir := t.TempDir()
	mk := func(name, profile string, freq string) string {
		p := filepath.Join(dir, name)
		cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error",
			"-f", "lavfi", "-i", "testsrc=size=320x568:rate=25:duration=2",
			"-f", "lavfi", "-i", "sine=frequency="+freq+":sample_rate=44100:duration=2",
			"-c:v", "libx264", "-pix_fmt", "yuv420p",
			"-c:a", "aac", "-profile:a", profile, "-b:a", "64k", "-ac", "2", "-shortest", p)
		if out, err := cmd.CombinedOutput(); err != nil {
			// 原生 aac 编码器不支持 HE profile（无 libfdk 时），跳过合成样本
			t.Skipf("make %s: %v %s", name, err, out)
		}
		return p
	}
	ep1 := mk("ep1.mp4", "aac_low", "440")
	ep2 := mk("ep2.mp4", "aac_he", "660")
	ep3 := mk("ep3.mp4", "aac_low", "880")
	for _, f := range []string{ep1, ep2, ep3} {
		info, err := probeFile(f)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s aot=%d profile=%s key=%s", filepath.Base(f), info.audioAot, info.aProfile, aacProfileKey(info))
	}
	out := filepath.Join(dir, "merged.mp4")
	if err := mergeEpisodesGo(dir, []string{ep1, ep2, ep3}, out, nil); err != nil {
		t.Fatal(err)
	}
	if st, err := os.Stat(out); err != nil || st.Size() == 0 {
		t.Fatalf("no output: %v", err)
	}
	info, err := probeFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if got := aacProfileKey(info); got != "lc" {
		t.Fatalf("merged audio profile = %s, want lc", got)
	}
	if n, sample := decodeAudioErrors(out); n > 0 {
		t.Fatalf("merged audio decode errors %d: %s", n, sample)
	}
	if info.duration < 5.5 || info.duration > 6.5 {
		t.Fatalf("merged duration %.2f, want ~6", info.duration)
	}
}

// 计划逻辑：LC 多数派 + HE 少数派，HE 集必须转音频；HE 多数派则全部降级 aac_low。
func TestMergePlanMixedAac(t *testing.T) {
	mk := func(aot int, profile string) *probeInfo {
		return &probeInfo{videoCodec: "hevc", width: 1080, height: 1920, vProfile: "Main",
			pixFmt: "yuv420p", videoTB: "1/90000", timescale: 90000, frameRate: 25, sar: "1:1",
			audioCodec: "aac", aProfile: profile, audioAot: aot, sampleRate: 44100, channels: 2,
			layout: "stereo", sampleFmt: "fltp", duration: 120, audioDuration: 120}
	}
	plan := buildMergePlan([]*probeInfo{mk(2, "LC"), mk(5, "HE-AAC"), mk(2, "LC")})
	if plan.aDowngrade {
		t.Fatal("LC majority should not downgrade all")
	}
	if plan.steps[0].audio || !plan.steps[1].audio || plan.steps[2].audio {
		t.Fatalf("steps audio = %v/%v/%v, want false/true/false",
			plan.steps[0].audio, plan.steps[1].audio, plan.steps[2].audio)
	}
	plan2 := buildMergePlan([]*probeInfo{mk(29, "HE-AACv2"), mk(29, "HE-AACv2"), mk(2, "LC")})
	if !plan2.aDowngrade {
		t.Fatal("HE majority must downgrade all to aac_low")
	}
	for i, s := range plan2.steps {
		if !s.audio {
			t.Fatalf("step %d audio=false, want all re-encode", i)
		}
	}
}

// 真实文件验证（env 门控）：MERGE_TEST_FILES=ep1,ep2,ep3 MERGE_TEST_OUT=/tmp/out.mp4
func TestMergeRealFiles(t *testing.T) {
	filesEnv := os.Getenv("MERGE_TEST_FILES")
	if filesEnv == "" {
		t.Skip("MERGE_TEST_FILES not set")
	}
	var files []string
	for _, f := range filepath.SplitList(filesEnv) {
		files = append(files, f)
	}
	out := os.Getenv("MERGE_TEST_OUT")
	if out == "" {
		out = filepath.Join(t.TempDir(), "merged.mp4")
	}
	dir := filepath.Dir(files[0])
	if err := mergeEpisodesGo(dir, files, out, func(p int, d string) { t.Logf("%d%% %s", p, d) }); err != nil {
		t.Fatal(err)
	}
	info, err := probeFile(out)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("merged %s %.1fs audio=%s/%s %dHz %dch", out, info.duration, info.audioCodec, aacProfileKey(info), info.sampleRate, info.channels)
	if n, sample := decodeAudioErrors(out); n > 0 {
		t.Fatalf("decode errors %d: %s", n, sample)
	}
}

// NAS ffprobe 把 bits_per_sample 输出成 number，旧 string 字段 unmarshal 直接报错。
func TestFfprobeNumericFields(t *testing.T) {
	var parsed struct {
		Streams []ffprobeStream `json:"streams"`
	}
	raw := `{"streams":[{"index":1,"codec_type":"audio","codec_name":"aac","sample_rate":"44100","channels":2,"duration":120.5,"start_time":0,"bits_per_raw_sample":"8","bits_per_sample":0}]}`
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		t.Fatal(err)
	}
	s := parsed.Streams[0]
	if string(s.BitsPerSample) != "0" || string(s.Duration) != "120.5" || string(s.StartTime) != "0" {
		t.Fatalf("got bits=%q dur=%q start=%q", s.BitsPerSample, s.Duration, s.StartTime)
	}
}

// 苹果标签回归：旧合并成品 hev1/avc3 在 iOS AVPlayer 有声无画，
// 下发前 applePlayableFile 应换成 hvc1/avc1 缓存副本。
func TestApplePlayableTagFix(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("no ffmpeg")
	}
	dir := t.TempDir()
	cases := []struct{ name, codec, bad, good string }{
		{"hev1.mp4", "libx265", "hev1", "hvc1"},
		{"avc3.mp4", "libx264", "avc3", "avc1"},
	}
	for _, tc := range cases {
		src := filepath.Join(dir, tc.name)
		cmd := exec.Command("ffmpeg", "-y", "-loglevel", "error",
			"-f", "lavfi", "-i", "testsrc=size=320x568:rate=25:duration=1",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1",
			"-c:v", tc.codec, "-pix_fmt", "yuv420p", "-tag:v", tc.bad,
			"-c:a", "aac", "-shortest", "-movflags", "+faststart", src)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Skipf("make %s: %v %s", tc.name, err, out)
		}
		if got := appleIncompatibleTag(src); got != tc.good {
			t.Fatalf("%s detect=%q want %q", tc.name, got, tc.good)
		}
		fixed := applePlayableFile(src, dir)
		if fixed == src {
			t.Fatalf("%s not fixed", tc.name)
		}
		if got := appleIncompatibleTag(fixed); got != "" {
			t.Fatalf("%s fixed still incompatible -> %q", tc.name, got)
		}
		info, err := probeFile(fixed)
		if err != nil || info.width == 0 {
			t.Fatalf("%s fixed probe: %+v %v", tc.name, info, err)
		}
		// 第二次走缓存，同一路径
		if again := applePlayableFile(src, dir); again != fixed {
			t.Fatalf("%s cache path changed %s -> %s", tc.name, fixed, again)
		}
	}
}

// ffconcat 的 file 条目必须写绝对路径并统一正斜杠：ffmpeg 以列表文件所在目录
// （.merge-work）解析相对条目，写相对路径时 Windows/Linux 都会把
// .merge-work + video/... 拼成不存在的路径（Windows 实测 Impossible to open）。
func TestWriteFFConcatAbsolutePaths(t *testing.T) {
	dir := t.TempDir()
	work := filepath.Join(dir, ".merge-work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	list := filepath.Join(work, "inputs.ffconcat")
	inputs := []string{
		filepath.Join("video", "ENEMY", "第01集.mp4"), // 相对路径输入（DOWNLOAD_DIR 为相对路径）
		filepath.Join(dir, "it's 02.mp4"),             // 绝对路径输入，且含单引号
	}
	if err := writeFFConcat(list, inputs); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(list)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != len(inputs)+1 || lines[0] != "ffconcat version 1.0" {
		t.Fatalf("unexpected ffconcat content: %q", raw)
	}
	for _, line := range lines[1:] {
		if !strings.HasPrefix(line, "file '") || !strings.HasSuffix(line, "'") {
			t.Fatalf("bad file line: %q", line)
		}
		p := strings.TrimSuffix(strings.TrimPrefix(line, "file '"), "'")
		p = strings.ReplaceAll(p, `'\''`, "'")
		if !filepath.IsAbs(filepath.FromSlash(p)) {
			t.Fatalf("ffconcat entry is not absolute: %q", p)
		}
		if strings.Contains(p, `\`) {
			t.Fatalf("ffconcat entry should use forward slashes on every platform: %q", p)
		}
	}
	if !strings.Contains(lines[2], `it'\''s 02.mp4`) {
		t.Fatalf("single quote not escaped: %q", lines[2])
	}
}
