package main

// 合并逻辑对照原版 Node server/downloader.js mergeEpisodes/buildPlan 移植。
// 关键点（Go 旧版裸 concat -c copy 缺失，导致声音乱码）：
//   - 逐集 ffprobe，视频/音频参数按多数派定目标，只处理偏离的集；
//   - AAC profile 必须比（extradata AOT 优先）：LC 与 HE-AAC(SBR/PS) 混拼时
//     播放器按首集 extradata 解码，HE 集被按 LC 解就是满耳噪音/变调；
//     多数派不是 AAC-LC 时全部转 aac_low；
//   - 音画起点差/音轨尾巴过长要校准/裁齐，否则集边界累积错位；
//   - 有音频处理时整轨重编码一次，消除逐集 priming 在集边界留下的接缝；
//   - concat 用 -copyts + 统一 timescale + avc1/hvc1 标签（avc3/hev1 苹果 AVPlayer 不认、只有声音没画面，Gy 2026-12-21 真机）；
//   - 产物音频全解码校验，不过就整轨重编码重合，仍不过报错不出坏片。

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math"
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

// 对照原版：VEYRA_AUDIT_AUDIO=0 关音频体检；VEYRA_MERGE_H265=0 关合并后转 H.265。
var auditAudio = os.Getenv("VEYRA_AUDIT_AUDIO") != "0"
var mergeH265 = os.Getenv("VEYRA_MERGE_H265") != "0"

func transcodeCRF() int {
	n, _ := strconv.Atoi(os.Getenv("VEYRA_TRANSCODE_CRF"))
	if n == 0 {
		n = 23
	}
	if n < 16 {
		n = 16
	}
	if n > 32 {
		n = 32
	}
	return n
}
func transcodePreset() string {
	if v := os.Getenv("VEYRA_TRANSCODE_PRESET"); v != "" {
		return v
	}
	return "fast"
}

type probeInfo struct {
	videoCodec, vProfile, vTag, pixFmt, videoTB            string
	frameRateRaw, sar, fieldOrder                          string
	width, height, vBitDepth                               int
	frameRate                                              float64
	audioCodec, aProfile, aTag, layout, sampleFmt, audioTB string
	audioAot, sampleRate, channels, aBitDepth, audioErrors int
	duration, audioDuration, videoStart, audioStart        float64
	avOffset, avDrift                                      float64
	timescale, audioTimescale                              int
}

// flexString 容忍 ffprobe 不同版本把同一字段输出成 string 或 number
// （如 bits_per_sample 在 NAS 的 ffprobe 里是 number 0，旧版是 "0"），
// 直接用 string 接会 unmarshal 报错整集编码检测失败。
type flexString string

func (f *flexString) UnmarshalJSON(data []byte) error {
	if len(data) == 0 || string(data) == "null" {
		*f = ""
		return nil
	}
	if data[0] == '"' {
		var s string
		if err := json.Unmarshal(data, &s); err != nil {
			return err
		}
		*f = flexString(s)
		return nil
	}
	*f = flexString(string(data))
	return nil
}

type ffprobeStream struct {
	Index         int        `json:"index"`
	CodecType     string     `json:"codec_type"`
	CodecName     string     `json:"codec_name"`
	Width         int        `json:"width"`
	Height        int        `json:"height"`
	Profile       string     `json:"profile"`
	SampleRate    flexString `json:"sample_rate"`
	Channels      int        `json:"channels"`
	ChannelLayout string     `json:"channel_layout"`
	Duration      flexString `json:"duration"`
	StartTime     flexString `json:"start_time"`
	TimeBase      string     `json:"time_base"`
	PixFmt        string     `json:"pix_fmt"`
	RFrameRate    string     `json:"r_frame_rate"`
	AvgFrameRate  string     `json:"avg_frame_rate"`
	SAR           string     `json:"sample_aspect_ratio"`
	BitsPerRaw    flexString `json:"bits_per_raw_sample"`
	FieldOrder    string     `json:"field_order"`
	SampleFmt     string     `json:"sample_fmt"`
	BitsPerSample flexString `json:"bits_per_sample"`
	CodecTag      string     `json:"codec_tag_string"`
	Extradata     string     `json:"extradata"`
}

func runCapture(name string, args ...string) (string, string, error) {
	cmd := exec.Command(name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func runCaptureTimeout(timeout time.Duration, name string, args ...string) (string, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	return stdout.String(), stderr.String(), err
}

func aacAot(extradata string) int {
	if extradata == "" {
		return 0
	}
	// ffprobe -show_data 的 hexdump：去掉行首偏移，取首段连续 hex
	re := regexp.MustCompile(`(?m)^[ \t]*[0-9a-fA-F]+:[ \t]*`)
	s := re.ReplaceAllString(extradata, " ")
	parts := regexp.MustCompile(`\s{2,}`).Split(strings.TrimSpace(s), -1)
	if len(parts) == 0 {
		return 0
	}
	hex := strings.Join(strings.Fields(parts[0]), "")
	if len(hex) < 2 {
		return 0
	}
	v, err := strconv.ParseInt(hex[:2], 16, 32)
	if err != nil {
		return 0
	}
	aot := int(v) >> 3
	if aot == 31 {
		return 0
	}
	return aot
}

func normRate(raw string) float64 {
	raw = strings.TrimSpace(raw)
	if p := strings.Split(raw, "/"); len(p) == 2 {
		a, _ := strconv.ParseFloat(p[0], 64)
		b, _ := strconv.ParseFloat(p[1], 64)
		if b != 0 {
			return math.Round(a/b*1000) / 1000
		}
		return 0
	}
	n, _ := strconv.ParseFloat(raw, 64)
	return math.Round(n*1000) / 1000
}

func normSar(raw string) string {
	p := strings.Split(strings.TrimSpace(raw), ":")
	if len(p) != 2 {
		return "1:1"
	}
	a, _ := strconv.Atoi(p[0])
	b, _ := strconv.Atoi(p[1])
	if a == 0 || b == 0 || a == b {
		return "1:1"
	}
	return fmt.Sprintf("%d:%d", a, b)
}

func probeFile(file string) (*probeInfo, error) {
	out, stderr, err := runCaptureTimeout(60*time.Second, "ffprobe", "-v", "error", "-show_data", "-show_entries",
		"stream=index,codec_type,codec_name,width,height,profile,sample_rate,channels,channel_layout,duration,start_time,time_base,pix_fmt,codec_tag_string,r_frame_rate,avg_frame_rate,sample_aspect_ratio,bits_per_raw_sample,field_order,sample_fmt,bits_per_sample,extradata",
		"-of", "json", file)
	if err != nil {
		return nil, fmt.Errorf("ffprobe 探测失败: %s", truncateStr(strings.TrimSpace(stderr), 300))
	}
	var parsed struct {
		Streams []ffprobeStream `json:"streams"`
	}
	if err := json.Unmarshal([]byte(out), &parsed); err != nil {
		return nil, err
	}
	var video, audio *ffprobeStream
	for i := range parsed.Streams {
		s := &parsed.Streams[i]
		if s.CodecType == "video" && video == nil {
			video = s
		}
		if s.CodecType == "audio" && audio == nil {
			audio = s
		}
	}
	if video == nil {
		return nil, fmt.Errorf("分集没有视频轨道")
	}
	f64 := func(s string) float64 { v, _ := strconv.ParseFloat(s, 64); return v }
	rateRaw := video.AvgFrameRate
	if rateRaw == "" {
		rateRaw = video.RFrameRate
	}
	info := &probeInfo{
		videoCodec: video.CodecName, width: video.Width, height: video.Height,
		vProfile: video.Profile, vTag: video.CodecTag, pixFmt: video.PixFmt, videoTB: video.TimeBase,
		frameRateRaw: rateRaw, frameRate: normRate(rateRaw), sar: normSar(video.SAR), fieldOrder: video.FieldOrder,
		duration: f64(string(video.Duration)), videoStart: f64(string(video.StartTime)),
	}
	if rateRaw == "0/0" {
		info.frameRateRaw = ""
	}
	info.vBitDepth, _ = strconv.Atoi(string(video.BitsPerRaw))
	if p := strings.Split(video.TimeBase, "/"); len(p) == 2 {
		info.timescale, _ = strconv.Atoi(p[1])
	}
	if audio != nil {
		info.audioCodec = audio.CodecName
		info.aProfile = audio.Profile
		info.aTag = audio.CodecTag
		info.aBitDepth, _ = strconv.Atoi(string(audio.BitsPerSample))
		if audio.CodecName == "aac" {
			info.audioAot = aacAot(audio.Extradata)
		}
		info.sampleRate, _ = strconv.Atoi(string(audio.SampleRate))
		info.channels = audio.Channels
		info.layout = audio.ChannelLayout
		info.sampleFmt = audio.SampleFmt
		info.audioTB = audio.TimeBase
		info.audioDuration = f64(string(audio.Duration))
		info.audioStart = f64(string(audio.StartTime))
		info.avOffset = info.videoStart - info.audioStart
		info.avDrift = info.audioDuration - info.duration
		if p := strings.Split(audio.TimeBase, "/"); len(p) == 2 {
			info.audioTimescale, _ = strconv.Atoi(p[1])
		}
	}
	return info, nil
}

func normLayout(info *probeInfo) string {
	if s := strings.ToLower(strings.TrimSpace(info.layout)); s != "" {
		return s
	}
	switch info.channels {
	case 1:
		return "mono"
	case 2:
		return "stereo"
	case 6:
		return "5.1"
	case 8:
		return "7.1"
	}
	return fmt.Sprintf("%dch", info.channels)
}

func normAacProfile(raw string) string {
	p := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case p == "":
		return "lc"
	case strings.Contains(p, "eld"):
		return "eld"
	case strings.Contains(p, "he-aacv2") || (strings.Contains(p, "he-aac") && strings.Contains(p, "v2")):
		return "hev2"
	case strings.Contains(p, "he-aac") || strings.Contains(p, "sbr") || strings.Contains(p, "ps"):
		return "he"
	case strings.Contains(p, "lc") || strings.Contains(p, "low complexity"):
		return "lc"
	case strings.Contains(p, "main"):
		return "main"
	}
	return p
}

func aacProfileKey(info *probeInfo) string {
	if info.audioAot != 0 {
		if info.audioAot == 2 {
			return "lc"
		}
		return fmt.Sprintf("aot%d", info.audioAot)
	}
	return normAacProfile(info.aProfile)
}

func aacCopyable(info *probeInfo) bool {
	return strings.ToLower(info.audioCodec) == "aac" && aacProfileKey(info) == "lc"
}

func aProfileText(info *probeInfo) string {
	if info.audioAot != 0 {
		m := map[int]string{1: "Main", 2: "LC", 3: "SSR", 4: "LTP", 5: "HE-AAC", 29: "HE-AACv2"}
		if v, ok := m[info.audioAot]; ok {
			return v
		}
		return fmt.Sprintf("AOT%d", info.audioAot)
	}
	if info.aProfile != "" {
		return info.aProfile
	}
	return "-"
}

func videoDiffText(info, target *probeInfo) []string {
	var out []string
	if info.videoCodec != target.videoCodec {
		out = append(out, fmt.Sprintf("编码 %s→%s", info.videoCodec, target.videoCodec))
	}
	if info.width != target.width || info.height != target.height {
		out = append(out, fmt.Sprintf("分辨率 %dx%d→%dx%d", info.width, info.height, target.width, target.height))
	}
	if !strings.EqualFold(info.vProfile, target.vProfile) {
		out = append(out, fmt.Sprintf("profile %s→%s", orDash(info.vProfile), orDash(target.vProfile)))
	}
	if info.pixFmt != target.pixFmt {
		out = append(out, fmt.Sprintf("像素格式 %s→%s", info.pixFmt, target.pixFmt))
	}
	if info.vBitDepth != target.vBitDepth {
		out = append(out, fmt.Sprintf("位深 %s→%s", intOrDash(info.vBitDepth), intOrDash(target.vBitDepth)))
	}
	if info.frameRate != target.frameRate {
		out = append(out, fmt.Sprintf("帧率 %s→%s", floatOrDash(info.frameRate), floatOrDash(target.frameRate)))
	}
	if info.sar != target.sar {
		out = append(out, fmt.Sprintf("宽高比 %s→%s", info.sar, target.sar))
	}
	return out
}

func audioDiffText(info, target *probeInfo) []string {
	if target.audioCodec == "" && info.audioCodec == "" {
		return nil
	}
	if info.audioCodec == "" {
		return []string{"缺音轨→补静音"}
	}
	if target.audioCodec == "" {
		return []string{"多音轨→去掉"}
	}
	var out []string
	if info.audioCodec != target.audioCodec {
		out = append(out, fmt.Sprintf("编码 %s→%s", info.audioCodec, target.audioCodec))
	}
	if aacProfileKey(info) != aacProfileKey(target) {
		out = append(out, fmt.Sprintf("profile %s→%s", aProfileText(info), aProfileText(target)))
	}
	if info.sampleRate != target.sampleRate {
		out = append(out, fmt.Sprintf("采样率 %d→%d", info.sampleRate, target.sampleRate))
	}
	if info.channels != target.channels {
		out = append(out, fmt.Sprintf("声道 %d→%d", info.channels, target.channels))
	}
	if normLayout(info) != normLayout(target) {
		out = append(out, fmt.Sprintf("声道布局 %s→%s", normLayout(info), normLayout(target)))
	}
	if info.sampleFmt != target.sampleFmt {
		out = append(out, fmt.Sprintf("采样格式 %s→%s", info.sampleFmt, target.sampleFmt))
	}
	return out
}

func orDash(v string) string {
	if v == "" {
		return "-"
	}
	return v
}
func intOrDash(v int) string {
	if v == 0 {
		return "-"
	}
	return strconv.Itoa(v)
}
func floatOrDash(v float64) string {
	if v == 0 {
		return "-"
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

func videoKey(info *probeInfo) string {
	return strings.Join([]string{strings.ToLower(info.videoCodec),
		fmt.Sprintf("%dx%d", info.width, info.height), strings.ToLower(info.vProfile),
		info.pixFmt, strconv.Itoa(info.vBitDepth), strconv.FormatFloat(info.frameRate, 'f', -1, 64), info.sar}, "|")
}

func audioKey(info *probeInfo) string {
	if info.audioCodec == "" {
		return "(无音轨)"
	}
	return strings.Join([]string{strings.ToLower(info.audioCodec), aacProfileKey(info),
		strconv.Itoa(info.sampleRate), strconv.Itoa(info.channels), normLayout(info), info.sampleFmt}, "|")
}

type tallyGroup struct {
	key    string
	n      int
	first  int
	sample *probeInfo
}

func tally(infos []*probeInfo, key func(*probeInfo) string) []tallyGroup {
	groups := map[string]*tallyGroup{}
	var order []*tallyGroup
	for i, info := range infos {
		k := key(info)
		if g, ok := groups[k]; ok {
			g.n++
		} else {
			g = &tallyGroup{key: k, n: 1, first: i, sample: info}
			groups[k] = g
			order = append(order, g)
		}
	}
	sort.SliceStable(order, func(a, b int) bool {
		if order[a].n != order[b].n {
			return order[a].n > order[b].n
		}
		return order[a].first < order[b].first
	})
	out := make([]tallyGroup, len(order))
	for i, g := range order {
		out[i] = *g
	}
	return out
}

type mergeStep struct {
	video, audio, silence, dropAudio, sync, trim, remux bool
	reasons                                             []string
}

type mergePlan struct {
	timescale   int
	vCodec      string
	vWidth      int
	vHeight     int
	vProfile    string
	vPixFmt     string
	vFrameRaw   string
	vFrameRate  float64
	vDowngrade  bool
	aPresent    bool
	aSampleRate int
	aChannels   int
	aDowngrade  bool
	steps       []mergeStep
	notes       []string
	vGroups     []tallyGroup
	aGroups     []tallyGroup
}

func buildMergePlan(infos []*probeInfo, reencode bool) *mergePlan {
	vGroups := tally(infos, videoKey)
	aGroups := tally(infos, audioKey)
	vSample, aSample := vGroups[0].sample, aGroups[0].sample

	mp4Video := vSample.videoCodec == "h264" || vSample.videoCodec == "hevc"
	mp4Pix := map[string]bool{"yuv420p": true, "yuvj420p": true, "yuv420p10le": true,
		"yuv422p": true, "yuv422p10le": true, "yuv444p": true, "yuv444p10le": true}
	pix := vSample.pixFmt
	if pix == "" {
		pix = "yuv420p"
	}
	vDowngrade := !mp4Video || !mp4Pix[pix]
	timescale := vSample.timescale
	if timescale <= 0 || timescale > 10000000 {
		timescale = 90000
	}
	plan := &mergePlan{vGroups: vGroups, aGroups: aGroups, timescale: timescale, vWidth: vSample.width, vHeight: vSample.height,
		vProfile: vSample.vProfile, vPixFmt: pix, vFrameRaw: vSample.frameRateRaw,
		vFrameRate: vSample.frameRate, vDowngrade: vDowngrade}
	if vDowngrade {
		plan.vCodec, plan.vProfile, plan.vPixFmt = "h264", "high", "yuv420p"
	} else {
		plan.vCodec = vSample.videoCodec
	}

	plan.aPresent = aSample.audioCodec != ""
	plan.aDowngrade = plan.aPresent && !aacCopyable(aSample)
	plan.aSampleRate = aSample.sampleRate
	if plan.aSampleRate == 0 {
		plan.aSampleRate = 44100
	}
	plan.aChannels = aSample.channels
	if plan.aChannels == 0 {
		plan.aChannels = 2
	}

	// 比对目标（降级后口径）
	vCmp := *vSample
	if vDowngrade {
		vCmp.videoCodec, vCmp.pixFmt, vCmp.vProfile, vCmp.vBitDepth = plan.vCodec, plan.vPixFmt, plan.vProfile, 8
	}
	aCmp := *aSample
	if plan.aDowngrade {
		aCmp.audioCodec, aCmp.aProfile, aCmp.audioAot = "aac", "LC", 2
	}

	for _, info := range infos {
		var step mergeStep
		vDiff := videoDiffText(info, &vCmp)
		aDiff := audioDiffText(info, &aCmp)
		step.video = vDowngrade || len(vDiff) > 0
		if len(vDiff) > 0 {
			step.reasons = append(step.reasons, vDiff...)
		}
		step.silence = info.audioCodec == "" && aSample.audioCodec != ""
		step.dropAudio = info.audioCodec != "" && aSample.audioCodec == ""
		if len(aDiff) > 0 {
			step.reasons = append(step.reasons, aDiff...)
		}
		step.sync = info.audioCodec != "" && math.Abs(info.avOffset) > 0.002
		if step.sync {
			step.reasons = append(step.reasons, fmt.Sprintf("音画起点差 %.0fms", info.avOffset*1000))
		}
		step.trim = info.audioCodec != "" && info.avDrift > 0.04
		if step.trim {
			step.reasons = append(step.reasons, fmt.Sprintf("音轨比画面长 %.0fms，裁到画面时长", info.avDrift*1000))
		}
		// 关重新编码时视频偏离不再连带音频转码：音频参数一致就 copy 保留原码率
		step.audio = info.audioCodec != "" && !step.dropAudio &&
			(plan.aDowngrade || (reencode && step.video) || len(aDiff) > 0 || step.sync)
		tbDiff := info.videoTB != fmt.Sprintf("1/%d", timescale)
		step.remux = !step.video && (tbDiff || step.sync || step.trim || step.dropAudio)
		if step.remux && tbDiff {
			step.reasons = append(step.reasons, fmt.Sprintf("时间基 %s→1/%d（重封装）", info.videoTB, timescale))
		}
		plan.steps = append(plan.steps, step)
	}
	if vDowngrade {
		plan.notes = append(plan.notes, fmt.Sprintf("多数派编码 %s/%s 装不进 MP4，全部转 h264/yuv420p", vSample.videoCodec, pix))
	}
	if plan.aDowngrade {
		plan.notes = append(plan.notes, fmt.Sprintf("多数派音频 %s/%s 不统一，全部转 aac_low", aSample.audioCodec, orDash(aSample.aProfile)))
	}
	return plan
}

func runFFmpeg(args ...string) error {
	full := append([]string{"-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-y"}, args...)
	_, stderr, err := runCapture("ffmpeg", full...)
	if err != nil {
		msg := strings.TrimSpace(stderr)
		if msg == "" {
			msg = err.Error()
		}
		return fmt.Errorf("%s", truncateStr(msg, 500))
	}
	return nil
}

// decodeErrors 对照原版：全解码指定流统计真错误（时间戳不单调提示不算）。
func decodeErrors(file, selector string) (int, string) {
	_, stderr, err := runCaptureTimeout(15*time.Minute, "ffmpeg", "-v", "error", "-nostdin", "-i", file, "-map", selector, "-f", "null", "-")
	if err != nil && stderr == "" {
		return 1, truncateStr(err.Error(), 200)
	}
	realRe := regexp.MustCompile(`(?i)error|invalid|cannot|corrupt|truncat|fail|missing|decode|illegal`)
	ignoreRe := regexp.MustCompile(`(?i)non monotonically increasing|Application provided invalid`)
	n := 0
	var samples []string
	for _, line := range strings.Split(stderr, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || !realRe.MatchString(line) || ignoreRe.MatchString(line) {
			continue
		}
		n++
		if len(samples) < 2 {
			samples = append(samples, line)
		}
	}
	return n, truncateStr(strings.Join(samples, " | "), 300)
}

func decodeAudioErrors(file string) (int, string) { return decodeErrors(file, "0:a:0?") }

// seamStats 对照原版接缝体检：相邻音包间隔不足半帧长算接缝。
func seamStats(file string) (total, seams, dup int, frameDur float64) {
	out, _, err := runCaptureTimeout(15*time.Minute, "ffprobe", "-v", "error", "-select_streams", "a:0",
		"-show_entries", "packet=pts_time", "-of", "csv=p=0", file)
	if err != nil {
		return 0, 0, 0, 0
	}
	var pts []float64
	for _, line := range strings.Split(out, "\n") {
		if v, e := strconv.ParseFloat(strings.TrimSpace(line), 64); e == nil {
			pts = append(pts, v)
		}
	}
	if len(pts) < 3 {
		return len(pts), 0, 0, 0
	}
	var deltas []float64
	for i := 1; i < len(pts) && len(deltas) < 800; i++ {
		if d := pts[i] - pts[i-1]; d > 0.0001 {
			deltas = append(deltas, d)
		}
	}
	sort.Float64s(deltas)
	if len(deltas) == 0 {
		return len(pts), 0, 0, 0
	}
	frameDur = deltas[len(deltas)/2]
	for i := 1; i < len(pts); i++ {
		d := pts[i] - pts[i-1]
		if d <= 0 {
			dup++
		} else if d < frameDur*0.5 {
			seams++
		}
	}
	return len(pts), seams, dup, math.Round(frameDur*1e6) / 1e6
}

type auditResult struct {
	audioErrors int
	sample      string
	problems    []string
	seamTotal   int
	seams       int
	dup         int
	frameDur    float64
	text        string
}

// auditOutput 对照原版产物体检：参数落点 + 音频全解码 + 接缝。
func auditOutput(file string, targetSR, targetCh int, expectAudio bool) auditResult {
	info, err := probeFile(file)
	if err != nil {
		return auditResult{audioErrors: 1, sample: "产物无法解析: " + err.Error()}
	}
	var problems []string
	if expectAudio && info.audioCodec == "" {
		problems = append(problems, "产物里没有音轨")
	}
	if expectAudio && info.audioCodec != "" {
		if targetSR != 0 && info.sampleRate != 0 && info.sampleRate != targetSR {
			problems = append(problems, fmt.Sprintf("采样率 %d≠%d", info.sampleRate, targetSR))
		}
		if targetCh != 0 && info.channels != 0 && info.channels != targetCh {
			problems = append(problems, fmt.Sprintf("声道 %d≠%d", info.channels, targetCh))
		}
	}
	healthN, healthSample := 0, ""
	if expectAudio {
		healthN, healthSample = decodeErrors(file, "0:a:0?")
	}
	var r auditResult
	if expectAudio && info.audioCodec != "" {
		r.seamTotal, r.seams, r.dup, r.frameDur = seamStats(file)
	}
	r.audioErrors = healthN
	for _, p := range problems {
		if p == "产物里没有音轨" {
			r.audioErrors++
		}
	}
	r.sample = healthSample
	r.problems = problems
	vText := "视频?"
	if info.videoCodec != "" {
		vText = strings.ToUpper(info.videoCodec)
	}
	aText := "无音轨"
	if info.audioCodec != "" {
		aText = fmt.Sprintf("%s %dHz %dch", strings.ToUpper(info.audioCodec), info.sampleRate, info.channels)
	}
	r.text = vText + " + " + aText
	return r
}

var h264Profiles = map[string]string{
	"constrained baseline": "baseline", "baseline": "baseline",
	"main": "main", "high": "high", "high 10": "high10",
}

var hevcEncoders []string
var hevcEncodersMu sync.Mutex

// hevcEncoderList 对照原版：VAAPI→QSV→NVENC→libx265→libkvazaar，真编探测后缓存。
// allowHardware=false（少数集转码）直接锁 libx265，避免硬件产物与源片混编。
func hevcEncoderList(allowHardware bool) []string {
	if !allowHardware {
		return []string{"libx265"}
	}
	hevcEncodersMu.Lock()
	defer hevcEncodersMu.Unlock()
	if hevcEncoders != nil {
		return hevcEncoders
	}
	out, _, _ := runCaptureTimeout(20*time.Second, "ffmpeg", "-hide_banner", "-encoders")
	probe := func(args []string, preArgs []string) bool {
		full := []string{"-hide_banner", "-v", "error"}
		full = append(full, preArgs...)
		full = append(full, "-f", "lavfi", "-i", "testsrc2=s=320x180:d=0.5")
		full = append(full, args...)
		full = append(full, "-f", "null", "-")
		_, _, err := runCaptureTimeout(30*time.Second, "ffmpeg", full...)
		return err == nil
	}
	var list []string
	_, driErr := os.Stat("/dev/dri/renderD128")
	hasDri := driErr == nil
	if hasDri && strings.Contains(out, "hevc_vaapi") {
		if probe([]string{"-vf", "format=nv12,hwupload", "-c:v", "hevc_vaapi", "-qp", "24"},
			[]string{"-init_hw_device", "vaapi=va:/dev/dri/renderD128"}) {
			list = append(list, "hevc_vaapi")
		}
	}
	if len(list) == 0 && hasDri && strings.Contains(out, "hevc_qsv") {
		if probe([]string{"-c:v", "hevc_qsv", "-global_quality", "24"}, nil) {
			list = append(list, "hevc_qsv")
		}
	}
	if strings.Contains(out, "hevc_nvenc") {
		if _, err := os.Stat("/dev/nvidia0"); err == nil &&
			probe([]string{"-c:v", "hevc_nvenc", "-cq", "24"}, nil) {
			list = append(list, "hevc_nvenc")
		}
	}
	if strings.Contains(out, "libx265") {
		list = append(list, "libx265")
	}
	if strings.Contains(out, "libkvazaar") {
		list = append(list, "libkvazaar")
	}
	if len(list) == 0 {
		list = append(list, "libx265")
	}
	if list[0] != "libx265" {
		log.Printf("[hevc] 硬件编码可用：%s（回退顺序）", strings.Join(list, " → "))
	} else {
		log.Printf("[hevc] 仅软件编码可用：libx265")
	}
	hevcEncoders = list
	return list
}

// hevcEncoderArgs 成片转码参数。vaapi 复用逐集合并已在用的参数
// （qp24/main/hvc1）；原版 vaapi 落到 libx265 分支导致成片一直 CPU 软编，
// 2026-12-25 Gy 批准改走核显，失败仍由调用方循环回退 libx265。
func hevcEncoderArgs(enc string) []string {
	crf := strconv.Itoa(transcodeCRF())
	switch enc {
	case "hevc_vaapi":
		return []string{"-c:v", "hevc_vaapi", "-qp", "24", "-profile:v", "main", "-tag:v", "hvc1"}
	case "hevc_qsv":
		return []string{"-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", crf, "-pix_fmt", "nv12", "-tag:v", "hvc1"}
	case "hevc_nvenc":
		return []string{"-c:v", "hevc_nvenc", "-preset", "p4", "-cq", crf, "-pix_fmt", "yuv420p", "-tag:v", "hvc1"}
	case "libkvazaar":
		return []string{"-c:v", "libkvazaar", "-preset", "ultrafast", "-qp", crf, "-pix_fmt", "yuv420p", "-tag:v", "hvc1"}
	}
	return []string{"-c:v", "libx265", "-preset", transcodePreset(), "-crf", crf, "-pix_fmt", "yuv420p", "-x265-params", "log-level=error", "-tag:v", "hvc1"}
}

// vaapiMergeQP 合并核显 QP 分档（2026-12-28 Gy 拍板）：源分辨率低于目标
// 多数派（放大集，如 720→1080）用 QP30 保画质，源即目标分辨率用 QP34 控体积。
// QP 只影响每集码率分配，不改变编码结构，全集同编码器拼接不花屏。
func vaapiMergeQP(srcW, srcH, tgtW, tgtH int) int {
	if (tgtW > 0 && srcW > 0 && srcW < tgtW) || (tgtH > 0 && srcH > 0 && srcH < tgtH) {
		return 30
	}
	return 34
}

// mergeHevcEncoderArgs 分集合并参数：tag hvc1（hev1 苹果不认），pix 跟多数派，crf21。
// qp 仅 hevc_vaapi 用（按源分辨率分档，见 vaapiMergeQP）；libx265 回退 crf 不变。
func mergeHevcEncoderArgs(enc, pix string, qp int) []string {
	if pix == "" {
		pix = "yuv420p"
	}
	switch enc {
	case "hevc_vaapi":
		return []string{"-c:v", "hevc_vaapi", "-qp", strconv.Itoa(qp), "-profile:v", "main", "-tag:v", "hvc1"}
	case "hevc_qsv":
		return []string{"-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", "21", "-look_ahead", "0", "-g", "60", "-bf", "3", "-pix_fmt", "nv12", "-tag:v", "hvc1"}
	case "hevc_nvenc":
		return []string{"-c:v", "hevc_nvenc", "-preset", "p4", "-cq", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"}
	case "libkvazaar":
		return []string{"-c:v", "libkvazaar", "-preset", "ultrafast", "-qp", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"}
	}
	return []string{"-c:v", "libx265", "-preset", "ultrafast", "-crf", "21", "-pix_fmt", pix, "-tag:v", "hvc1"}
}

// hevcTranscodeArgs 成片转 H.265 的完整 ffmpeg 参数。vaapi 必须在 -i 前
// init_hw_device、编码前 format=nv12,hwupload（与逐集合并同款拼法），
// 缺了会直接报错回退软编，等于没走核显。
func hevcTranscodeArgs(enc string, head, tail []string) []string {
	var args []string
	if enc == "hevc_vaapi" {
		args = append(args, "-init_hw_device", "vaapi=va:/dev/dri/renderD128")
	}
	args = append(args, head...)
	if enc == "hevc_vaapi" {
		args = append(args, "-vf", "format=nv12,hwupload")
	}
	args = append(args, hevcEncoderArgs(enc)...)
	args = append(args, tail...)
	return args
}

// transcodeToHevc 对照原版合并产物转 H.265：已是 HEVC 跳过，转完没变小保留原文件。
// 编码器顺序 hevcEncoderList(true)：核显 vaapi 优先，失败逐个回退到 libx265；
// 无核显（arm64/无 /dev/dri）探测阶段就只剩软编，不报错。
func transcodeToHevc(file, label string) bool {
	info, err := probeFile(file)
	if err != nil {
		log.Printf("[transcode] %s 探测失败，跳过: %s", label, err)
		return false
	}
	if strings.EqualFold(info.videoCodec, "hevc") {
		return false
	}
	st, err := os.Stat(file)
	if err != nil {
		return false
	}
	before := st.Size()
	dur := info.duration
	tmp := file + ".h265.mp4"
	audioCopy := info.audioCodec == "" || map[string]bool{"aac": true, "mp3": true, "ac3": true, "eac3": true, "alac": true}[strings.ToLower(info.audioCodec)]
	head := []string{"-i", file, "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn"}
	var tail []string
	if audioCopy {
		tail = []string{"-c:a", "copy"}
	} else {
		tail = []string{"-c:a", "aac", "-b:a", "128k"}
	}
	tail = append(tail, "-movflags", "+faststart", "-f", "mp4", tmp)
	for _, enc := range hevcEncoderList(true) {
		_ = os.Remove(tmp)
		args := hevcTranscodeArgs(enc, head, tail)
		if err := runFFmpeg(args...); err != nil {
			log.Printf("[transcode] %s %s 失败: %s", label, enc, err)
			_ = os.Remove(tmp)
			continue
		}
		after, err := probeFile(tmp)
		if err != nil {
			log.Printf("[transcode] %s %s 失败: %s", label, enc, err)
			_ = os.Remove(tmp)
			continue
		}
		if dur != 0 && math.Abs(after.duration-dur) > 3 {
			log.Printf("[transcode] %s %s 失败: 时长异常 %gs（源 %gs）", label, enc, after.duration, dur)
			_ = os.Remove(tmp)
			continue
		}
		st2, err := os.Stat(tmp)
		if err != nil || st2.Size() < 64*1024 {
			log.Printf("[transcode] %s %s 失败: 产物过小", label, enc)
			_ = os.Remove(tmp)
			continue
		}
		if float64(st2.Size()) >= float64(before)*0.95 {
			log.Printf("[transcode] %s 转码后没变小（%.1fMB → %.1fMB），保留原文件", label, float64(before)/1048576, float64(st2.Size())/1048576)
			_ = os.Remove(tmp)
			return false
		}
		_ = os.Remove(file)
		if err := os.Rename(tmp, file); err != nil {
			return false
		}
		quality := fmt.Sprintf("crf%d", transcodeCRF())
		if enc == "hevc_vaapi" {
			quality = "qp24"
		}
		log.Printf("[transcode] %s H.264→HEVC %s %s: %.1fMB → %.1fMB", label, enc, quality, float64(before)/1048576, float64(st2.Size())/1048576)
		return true
	}
	return false
}

// mergeEpisodesGo 直接复刻原版 Node mergeEpisodes（downloader.js:770-1043）：
// probe+逐集音频体检→多数派计划→硬件选择→逐集处理→concat→产物体检/重试。
// mergeOutcome 合并对齐转码统计，回给任务详情显形（关重新编码时尤其要让用户看见兜底）
type mergeOutcome struct {
	videoTranscoded int
	audioTranscoded int
	notes           []string
}

func mergeEpisodesGo(dir string, files []string, out string, reencode bool, report func(int, string)) (*mergeOutcome, error) {
	workDir := filepath.Join(dir, ".merge-work")
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return nil, err
	}
	infos := make([]*probeInfo, len(files))
	var corrupt []string
	for i, f := range files {
		if report != nil {
			report(int(math.Round(float64(i*5)/float64(len(files)))), fmt.Sprintf("检测分集编码 %d/%d", i+1, len(files)))
		}
		info, err := probeFile(f)
		if err != nil {
			return nil, fmt.Errorf("第 %d 集编码检测失败: %w", i+1, err)
		}
		infos[i] = info
		if auditAudio && info.audioCodec != "" {
			if n, sample := decodeErrors(f, "0:a:0?"); n > 0 {
				info.audioErrors = n
				corrupt = append(corrupt, fmt.Sprintf("第%d集(%d处)", i+1, n))
				log.Printf("[merge] 第 %d 集音频解码异常 %d 处：%s", i+1, n, sample)
			}
		}
	}
	plan := buildMergePlan(infos, reencode)
	outcome := &mergeOutcome{notes: plan.notes}
	for i := range infos {
		if infos[i].audioErrors > 0 {
			plan.steps[i].audio = true
		}
	}
	// 全集统一重编（2026-12-28 Gy 批准）：重新编码开、目标 HEVC 且有集需转视频时，
	// 不再少数集锁 libx265、多数集源片 copy 混拼；全集（含原本 copy 的多数派）
	// 统一用同一编码器重编，VAAPI 可用走核显，不可用/上次硬件失败整批 libx265。
	// 绝不 vaapi+x265 混编；单集硬件失败仍整批清理标记降级、重跑全 libx265。
	// 关重新编码不进此路，保持原不重新编码语义（少数对齐集锁 libx265）。
	hwFailedFlag := filepath.Join(workDir, ".hw-failed")
	_, hwFlagErr := os.Stat(hwFailedFlag)
	hwDisabled := hwFlagErr == nil
	needVideo0 := 0
	for _, st := range plan.steps {
		if st.video {
			needVideo0++
		}
	}
	unifyEnc := ""
	if reencode && plan.vCodec == "hevc" && needVideo0 > 0 {
		if hwDisabled {
			unifyEnc = "libx265"
		} else {
			unifyEnc = hevcEncoderList(true)[0]
		}
		for i := range plan.steps {
			plan.steps[i].video = true
			plan.steps[i].remux = false
			if infos[i].audioCodec != "" && !plan.steps[i].dropAudio {
				plan.steps[i].audio = true
			}
		}
		log.Printf("[merge] 全集统一重编：原需转视频 %d/%d 集，现 %d 集全部 %s 重编（含源片 copy 集），不混编",
			needVideo0, len(plan.steps), len(plan.steps), unifyEnc)
	}
	for _, st := range plan.steps {
		if st.video {
			outcome.videoTranscoded++
		}
		if st.audio {
			outcome.audioTranscoded++
		}
	}
	targetText := fmt.Sprintf("%s %dx%d", strings.ToUpper(plan.vCodec), plan.vWidth, plan.vHeight)
	if plan.vFrameRate != 0 {
		targetText += " " + strconv.FormatFloat(plan.vFrameRate, 'f', -1, 64) + "fps"
	}
	targetText += " " + plan.vPixFmt
	if plan.aPresent {
		targetText += fmt.Sprintf(" + AAC %dHz %dch", plan.aSampleRate, plan.aChannels)
	} else {
		targetText += " + 无音轨"
	}
	log.Printf("[merge] 多数派目标参数：%s（视频 %d 种 / 音频 %d 种）", targetText, len(plan.vGroups), len(plan.aGroups))
	fmtGroups := func(gs []tallyGroup) string {
		parts := make([]string, len(gs))
		for i, g := range gs {
			parts[i] = fmt.Sprintf("%s ×%d 集", strings.ReplaceAll(g.key, "|", " "), g.n)
		}
		return strings.Join(parts, " / ")
	}
	log.Printf("[merge] 视频分布：%s", fmtGroups(plan.vGroups))
	log.Printf("[merge] 音频分布：%s", fmtGroups(plan.aGroups))
	for _, note := range plan.notes {
		log.Printf("[merge] 整体降级：%s", note)
	}
	work := 0
	driftCount := 0
	for i, s := range plan.steps {
		if s.video || s.audio || s.silence || s.dropAudio || s.remux {
			work++
		}
		if len(s.reasons) > 0 {
			driftCount++
			if driftCount <= 12 {
				log.Printf("[merge] 第 %d 集偏离多数派：%s", i+1, strings.Join(s.reasons, "，"))
			}
		}
	}
	if driftCount > 12 {
		log.Printf("[merge] ……其余 %d 集同类差异省略", driftCount-12)
	}
	if work == 0 {
		log.Printf("[merge] 全部剧集参数一致，直接无损合并（不转码）")
	} else {
		log.Printf("[merge] %d/%d 集需处理（其中 %d 集参数与多数派有差异）", work, len(files), driftCount)
	}

	needVideo := 0
	for _, s := range plan.steps {
		if s.video {
			needVideo++
		}
	}
	// 非统一重编路径（关重新编码的对齐转码）：保持原防混编口径，少数对齐集锁 libx265。
	allowHardware := unifyEnc != "" && unifyEnc != "libx265"
	if unifyEnc == "hevc_vaapi" {
		qp30, qp34 := 0, 0
		for _, info := range infos {
			if vaapiMergeQP(info.width, info.height, plan.vWidth, plan.vHeight) == 30 {
				qp30++
			} else {
				qp34++
			}
		}
		log.Printf("[merge] VAAPI QP 分档：源低于目标 %dx%d 用 QP30 共 %d 集，源达目标用 QP34 共 %d 集", plan.vWidth, plan.vHeight, qp30, qp34)
	}
	if unifyEnc != "" {
		log.Printf("[merge] 需转视频 %d/%d 集 → 全集统一 %s", needVideo, len(plan.steps), unifyEnc)
	} else if needVideo > 0 {
		log.Printf("[merge] 需转视频 %d/%d 集 → 非统一重编路径，对齐集锁定 libx265 避免与源片混编", needVideo, len(plan.steps))
	}

	prepared := make([]string, len(files))
	for i, f := range files {
		info, step := infos[i], plan.steps[i]
		if !step.video && !step.audio && !step.silence && !step.dropAudio && !step.remux {
			prepared[i] = f
			continue
		}
		modeTag := "on"
		if !reencode {
			modeTag = "off"
		} else if unifyEnc != "" {
			// 编码器进缓存名：换编码器不复用旧产物，防 vaapi/x265 缓存混编；
			// vaapi 再带 QP 档，换档不复用旧 QP 产物
			modeTag = "on-" + strings.ReplaceAll(unifyEnc, "hevc_", "")
			if unifyEnc == "hevc_vaapi" {
				modeTag += "-qp" + strconv.Itoa(vaapiMergeQP(info.width, info.height, plan.vWidth, plan.vHeight))
			}
		}
		cooked := filepath.Join(workDir, fmt.Sprintf("ep%03d-fix8-%s.mp4", i+1, modeTag))
		if st, err := os.Stat(cooked); err == nil && st.Size() > 1024 {
			prepared[i] = cooked
			continue
		}
		action := "无损换封装(统一时间基)"
		switch {
		case step.video:
			action = "按多数派转码视频+音轨"
		case step.silence:
			action = "补静音音轨"
		case step.dropAudio:
			action = "去掉多余音轨"
		case step.trim:
			action = "裁齐音轨长度"
		case step.sync:
			action = "校准音画起点"
		case step.audio:
			action = "按多数派转码音轨"
		}
		if report != nil {
			report(5+int(math.Round(float64(i*55)/float64(len(files)))), fmt.Sprintf("%s第 %d 集", action, i+1))
		}
		var args []string
		audioInput := 0
		cut := !step.video && (step.sync || step.trim)
		if step.silence {
			layout := "stereo"
			if plan.aChannels == 1 {
				layout = "mono"
			}
			args = append(args, "-i", f, "-f", "lavfi", "-i",
				fmt.Sprintf("anullsrc=r=%d:cl=%s", plan.aSampleRate, layout))
			audioInput = -1
		} else if !step.video && (step.audio || cut) && info.audioCodec != "" {
			args = append(args,
				"-itsoffset", strconv.FormatFloat(-info.videoStart, 'f', 6, 64), "-i", f,
				"-itsoffset", strconv.FormatFloat(-info.audioStart, 'f', 6, 64), "-i", f)
			audioInput = 1
		} else {
			args = append(args, "-i", f)
		}
		args = append(args, "-map", "0:v:0", "-sn", "-dn", "-map_metadata", "-1", "-c:v", "copy")
		encUsed := ""
		if step.video {
			filters := []string{"setpts=PTS-STARTPTS"}
			if plan.vWidth > 0 && plan.vHeight > 0 {
				filters = append(filters,
					fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=decrease:flags=lanczos", plan.vWidth, plan.vHeight),
					fmt.Sprintf("pad=%d:%d:(ow-iw)/2:(oh-ih)/2", plan.vWidth, plan.vHeight))
			}
			filters = append(filters, "setsar=1")
			if plan.vFrameRate != 0 {
				raw := plan.vFrameRaw
				if raw == "" {
					raw = strconv.FormatFloat(plan.vFrameRate, 'f', -1, 64)
				}
				filters = append(filters, "fps="+raw)
			}
			if plan.vCodec == "hevc" {
				enc := unifyEnc
				if enc == "" {
					enc = hevcEncoderList(allowHardware)[0]
				}
				encUsed = enc
				vf := filters
				if enc == "hevc_vaapi" {
					vf = append(append([]string{}, filters...), "format=nv12", "hwupload")
					args = append([]string{"-init_hw_device", "vaapi=va:/dev/dri/renderD128"}, args...)
				} else if enc == "hevc_qsv" {
					vf = append(append([]string{}, filters...), "format=nv12")
				}
				args = append(args, "-vf", strings.Join(vf, ","))
				qp := vaapiMergeQP(info.width, info.height, plan.vWidth, plan.vHeight)
				if enc == "hevc_vaapi" {
					log.Printf("[merge] 第 %d 集源 %dx%d → 目标 %dx%d，hevc_vaapi QP%d", i+1, info.width, info.height, plan.vWidth, plan.vHeight, qp)
				}
				args = append(args, mergeHevcEncoderArgs(enc, plan.vPixFmt, qp)...)
			} else {
				profile := h264Profiles[strings.ToLower(plan.vProfile)]
				if profile == "" {
					profile = "high"
					if strings.Contains(plan.vPixFmt, "10") {
						profile = "high10"
					}
				}
				args = append(args, "-vf", strings.Join(filters, ","),
					"-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
					"-profile:v", profile, "-pix_fmt", plan.vPixFmt)
			}
		}
		if step.silence {
			args = append(args, "-map", "1:a:0", "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k",
				"-ar", strconv.Itoa(plan.aSampleRate), "-ac", strconv.Itoa(plan.aChannels), "-shortest")
		} else if step.dropAudio || info.audioCodec == "" {
			args = append(args, "-an")
		} else {
			args = append(args, "-map", fmt.Sprintf("%d:a:0", audioInput))
			if step.audio {
				args = append(args, "-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k",
					"-ar", strconv.Itoa(plan.aSampleRate), "-ac", strconv.Itoa(plan.aChannels),
					"-af", fmt.Sprintf("aresample=%d:async=1:first_pts=0", plan.aSampleRate))
			} else {
				args = append(args, "-c:a", "copy")
			}
		}
		if (step.video || step.audio || step.silence || cut) && info.duration > 0 {
			args = append(args, "-t", strconv.FormatFloat(info.duration, 'f', -1, 64))
		}
		args = append(args, "-max_muxing_queue_size", "4096",
			"-video_track_timescale", strconv.Itoa(plan.timescale),
			"-avoid_negative_ts", "make_zero", "-f", "mp4", "-y", cooked)
		if err := runFFmpeg(args...); err != nil {
			if encUsed != "" && encUsed != "libx265" {
				_ = os.Remove(cooked)
				_ = os.WriteFile(hwFailedFlag, []byte(strconv.FormatInt(time.Now().UnixMilli(), 10)), 0o644)
				if entries, e := os.ReadDir(workDir); e == nil {
					for _, en := range entries {
						if matched, _ := filepath.Match("ep*-fix*.mp4", en.Name()); matched {
							_ = os.Remove(filepath.Join(workDir, en.Name()))
						}
					}
				}
				return nil, fmt.Errorf("第 %d 集 %s 硬件编码失败（%s）；硬件产物与软件产物不能混编，已清理硬件缓存并标记降级，请重跑（重跑整批全集统一 libx265）", i+1, encUsed, err)
			}
			return nil, fmt.Errorf("FFmpeg 处理失败: %w", err)
		}
		prepared[i] = cooked
	}

	if report != nil {
		report(62, "合并分集")
	}
	listFile := filepath.Join(workDir, "inputs.ffconcat")
	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	for _, f := range prepared {
		b.WriteString("file '" + strings.ReplaceAll(f, "'", `'\''`) + "'\n")
	}
	if err := os.WriteFile(listFile, []byte(b.String()), 0o644); err != nil {
		return nil, err
	}
	anyAudioWork := false
	totalDur := 0.0
	allDur := true
	for i, s := range plan.steps {
		if s.audio || s.silence || s.trim || s.sync {
			anyAudioWork = true
		}
		if infos[i].duration > 0 {
			totalDur += infos[i].duration
		} else {
			allDur = false
		}
	}
	if !allDur {
		totalDur = 0
	}
	// 关重新编码跳过整轨音频重编码（保原码率）；产物体检不过仍有整轨重试兜底
	wholeAudio := reencode && plan.aPresent && anyAudioWork && totalDur > 0
	concatArgs := []string{"-copyts", "-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "0", "-i", listFile,
		"-map", "0:v:0", "-sn", "-dn"}
	if wholeAudio {
		log.Printf("[merge] 音频整轨重编码：消除 %d 处集边界接缝，视频保持 copy（音频 %.1f 分钟）", len(files)-1, totalDur/60)
		if report != nil {
			report(66, fmt.Sprintf("音频整轨重编码（%.0f 分钟音频，消除拼接点）", totalDur/60))
		}
		concatArgs = append(concatArgs, "-map", "0:a:0?", "-c:v", "copy",
			"-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k",
			"-ar", strconv.Itoa(plan.aSampleRate), "-ac", strconv.Itoa(plan.aChannels),
			"-af", fmt.Sprintf("aresample=%d:async=1:first_pts=0", plan.aSampleRate),
			"-t", strconv.FormatFloat(totalDur, 'f', 3, 64))
	} else {
		concatArgs = append(concatArgs, "-map", "0:a:0?", "-c", "copy")
	}
	concatArgs = append(concatArgs, "-video_track_timescale", strconv.Itoa(plan.timescale), "-movflags", "+faststart")
	if plan.vCodec == "h264" {
		concatArgs = append(concatArgs, "-tag:v", "avc1")
	} else if plan.vCodec == "hevc" {
		concatArgs = append(concatArgs, "-tag:v", "hvc1")
	}
	concatArgs = append(concatArgs, "-y", out)
	if err := runFFmpeg(concatArgs...); err != nil {
		return nil, fmt.Errorf("FFmpeg 处理失败: %w", err)
	}

	expectAudio := plan.aPresent
	if report != nil {
		report(96, "校验合并产物音轨")
	}
	audit := auditOutput(out, plan.aSampleRate, plan.aChannels, expectAudio)
	if audit.audioErrors > 0 && expectAudio {
		log.Printf("[merge] 产物音频校验未通过（%d 处）：%s", audit.audioErrors, audit.sample)
		if report != nil {
			report(97, fmt.Sprintf("音轨校验未通过（%d 处），整轨重编码后再合一次", audit.audioErrors))
		}
		retryArgs := []string{"-copyts", "-protocol_whitelist", "file,pipe", "-f", "concat", "-safe", "0", "-i", listFile,
			"-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-c:v", "copy",
			"-c:a", "aac", "-profile:a", "aac_low", "-b:a", "128k",
			"-ar", strconv.Itoa(plan.aSampleRate), "-ac", strconv.Itoa(plan.aChannels),
			"-af", fmt.Sprintf("aresample=%d:async=1:first_pts=0", plan.aSampleRate)}
		if totalDur > 0 {
			retryArgs = append(retryArgs, "-t", strconv.FormatFloat(totalDur, 'f', 3, 64))
		}
		retryArgs = append(retryArgs, "-video_track_timescale", strconv.Itoa(plan.timescale), "-movflags", "+faststart")
		if plan.vCodec == "h264" {
			retryArgs = append(retryArgs, "-tag:v", "avc1")
		} else if plan.vCodec == "hevc" {
			retryArgs = append(retryArgs, "-tag:v", "hvc1")
		}
		retryArgs = append(retryArgs, "-y", out)
		if err := runFFmpeg(retryArgs...); err != nil {
			return nil, fmt.Errorf("FFmpeg 处理失败: %w", err)
		}
		audit = auditOutput(out, plan.aSampleRate, plan.aChannels, expectAudio)
	}
	if audit.audioErrors > 0 {
		msg := fmt.Sprintf("合并产物音频有 %d 处解码错误", audit.audioErrors)
		if len(corrupt) > 0 {
			show := corrupt
			if len(show) > 5 {
				show = show[:5]
			}
			msg += "，疑似这些集下载不完整：" + strings.Join(show, "、")
			if len(corrupt) > 5 {
				msg += fmt.Sprintf(" 等 %d 集", len(corrupt))
			}
		}
		return nil, fmt.Errorf("%s，请删掉对应集重新下载后再合并", msg)
	}
	if len(audit.problems) > 0 {
		log.Printf("[merge] 产物音频参数偏差（不影响播放）：%s", strings.Join(audit.problems, "，"))
	}
	if audit.seams > 0 || audit.dup > 1 {
		log.Printf("[merge] 产物接缝 %d 处 / 重复时间戳 %d 处（帧长 %gs，共 %d 包）：集边界 seek 可能轻微咔哒，解码无误则不阻断出片",
			audit.seams, audit.dup, audit.frameDur, audit.seamTotal)
	} else if audit.seamTotal > 0 {
		log.Printf("[merge] 产物接缝 0 处（%d 包全连续）", audit.seamTotal)
	}
	_ = os.RemoveAll(workDir)
	if report != nil {
		report(100, "合并完成")
	}
	return outcome, nil
}
