package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 转码方式：硬件加速（自动识别核显/独显型号）或 CPU 软件转码。
const (
	transcodeModeHardware = "hardware"
	transcodeModeCPU      = "cpu"
)

func validTranscodeMode(m string) bool {
	return m == transcodeModeHardware || m == transcodeModeCPU
}

func transcodeMode() string {
	if settingsStore != nil {
		if m := settingsStore.get().TranscodeMode; validTranscodeMode(m) {
			return m
		}
	}
	return transcodeModeHardware
}

// 指定转码显卡：空 / auto = 自动（独显优先 → 核显 → CPU），否则为 gpuInfo.ID（<vendor>:<type>:<序号>）。
// 有核显又有独显时可以指定用哪一块；指定设备本机不可用时回退自动。
var transcodeDeviceRE = regexp.MustCompile(`^[a-z]+:(igpu|dgpu):[0-9]+$`)

func normalizeTranscodeDevice(d string) string {
	d = strings.ToLower(strings.TrimSpace(d))
	if d == "" || d == "auto" {
		return ""
	}
	return d
}

func validTranscodeDevice(d string) bool {
	d = normalizeTranscodeDevice(d)
	return d == "" || transcodeDeviceRE.MatchString(d)
}

func selectedTranscodeDevice() string {
	if settingsStore != nil {
		if d := normalizeTranscodeDevice(settingsStore.get().TranscodeDevice); validTranscodeDevice(d) {
			return d
		}
	}
	return ""
}

// gpuInfo 是自动识别出的显卡型号与硬件编码可用性。
type gpuInfo struct {
	ID        string `json:"id"`        // 稳定标识 <vendor>:<type>:<序号>，例如 nvidia:dgpu:0 / intel:igpu:0
	Name      string `json:"name"`      // 例如 "NVIDIA GeForce GTX 1660" / "Intel(R) UHD Graphics 770"
	Vendor    string `json:"vendor"`    // intel | amd | nvidia
	Type      string `json:"type"`      // igpu（核显） | dgpu（独显）
	Encoder   string `json:"encoder"`   // 该卡实际可用的 HEVC 硬件编码器
	Available bool   `json:"available"` // 当前服务器是否能用该卡做硬件转码
}

type transcodeStatus struct {
	Enabled       bool      `json:"enabled"`
	Mode          string    `json:"mode"`
	Device        string    `json:"device"` // 指定使用的显卡 ID，空 = 自动
	GPUs          []gpuInfo `json:"gpus"`
	Encoder       string    `json:"encoder"`
	EncoderLabel  string    `json:"encoderLabel"`
	IsCPU         bool      `json:"isCpu"`
	DeviceMissing bool      `json:"deviceMissing,omitempty"`
	Reason        string    `json:"reason,omitempty"`
}

// encoderChoice 是一条经过真编探测可用的 HEVC 编码方案。
// PreArgs 必须放在 -i 之前；VF 追加在调用方已有的 -vf 之后；
// Args / MergeArgs 分别对应逐集转码与合并混编参数，与 ProbeArgs 保持同一编码器选项族。
type encoderChoice struct {
	Name      string
	Label     string
	Vendor    string
	GPUID     string // 产自哪块显卡（gpuInfo.ID），用于按设备筛选
	GPUName   string
	GPUType   string
	IsCPU     bool
	PreArgs   []string
	VF        []string
	ProbeArgs []string
	Args      []string
	MergeArgs []string
}

type transcodePlan struct {
	GPUs          []gpuInfo
	Chain         []encoderChoice
	Device        string // 生效的指定显卡 ID（空 = 自动）
	DeviceMissing bool   // 指定了显卡但当前探测不到/不可用，已回退自动
}

// 管理台优先：settings.json 随时可改，环境变量只作首次初始化默认值。
func transcodeEnabled() bool {
	if settingsStore != nil {
		return settingsStore.get().TranscodeEnabled
	}
	return cfg.TranscodeHEVC
}

var (
	transcodeCacheMu sync.Mutex
	transcodeCache   *transcodePlan

	ffmpegEncodersOnce sync.Once
	ffmpegEncodersOut  string
)

func invalidateTranscodeCache() {
	transcodeCacheMu.Lock()
	transcodeCache = nil
	transcodeCacheMu.Unlock()
}

func ffmpegAvailable() bool {
	_, err := exec.LookPath("ffmpeg")
	return err == nil
}

func ffmpegEncoderList() string {
	ffmpegEncodersOnce.Do(func() {
		if !ffmpegAvailable() {
			return
		}
		out, _, err := runCaptureTimeout(15*time.Second, "ffmpeg", "-hide_banner", "-encoders")
		if err == nil {
			ffmpegEncodersOut = out
		}
	})
	return ffmpegEncodersOut
}

func probeEncoder(c encoderChoice) bool {
	if !ffmpegAvailable() {
		return false
	}
	full := []string{"-hide_banner", "-v", "error"}
	full = append(full, c.PreArgs...)
	full = append(full, "-f", "lavfi", "-i", "testsrc2=s=320x180:d=0.2")
	if len(c.VF) > 0 {
		full = append(full, "-vf", strings.Join(c.VF, ","))
	}
	full = append(full, c.ProbeArgs...)
	full = append(full, "-f", "null", "-")
	_, _, err := runCaptureTimeout(12*time.Second, "ffmpeg", full...)
	return err == nil
}

func readTrim(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func normalizeVendor(v string) string {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(v), "0x")) {
	case "8086":
		return "intel"
	case "1002":
		return "amd"
	case "10de":
		return "nvidia"
	}
	return ""
}

var cardDirRE = regexp.MustCompile(`^card[0-9]+$`)
var pciSlotRE = regexp.MustCompile(`^[0-9a-fA-F]{4}:[0-9a-fA-F]{2}:[0-9a-fA-F]{2}\.[0-9a-fA-F]$`)

func driRenderNodes() []string {
	if runtime.GOOS != "linux" {
		return nil
	}
	nodes, _ := filepath.Glob("/dev/dri/renderD*")
	sort.Strings(nodes)
	return nodes
}

func pciSlotOfDRMNode(node string) string {
	link := "/sys/class/drm/" + node + "/device"
	slot := filepath.Base(link)
	if pciSlotRE.MatchString(slot) {
		return slot
	}
	return ""
}

// vendorOfRenderNode 通过 sysfs 读 /dev/dri/renderD* 的 PCI 厂商 ID。
func vendorOfRenderNode(node string) string {
	return normalizeVendor(readTrim("/sys/class/drm/" + node + "/device/vendor"))
}

func lspciModel(slot string) string {
	if slot == "" {
		return ""
	}
	out, _, err := runCaptureTimeout(4*time.Second, "lspci", "-s", slot)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(out, "\n") {
		idx := strings.Index(line, ": ")
		if idx < 0 {
			continue
		}
		desc := strings.TrimSpace(line[idx+2:])
		for _, prefix := range []string{
			"Intel Corporation ",
			"Advanced Micro Devices, Inc. [AMD/ATI] ",
			"Advanced Micro Devices, Inc. [AMD] ",
			"NVIDIA Corporation ",
		} {
			desc = strings.TrimPrefix(desc, prefix)
		}
		if i := strings.Index(desc, " (rev "); i > 0 {
			desc = desc[:i]
		}
		return strings.TrimSpace(desc)
	}
	return ""
}

// 常见 PCI 设备号兜底：NAS 上通常没有 lspci，用 sysfs 的 vendor:device 反查型号。
var pciModelNames = map[string]string{
	"intel:3e92": "Intel UHD Graphics 630",
	"intel:3e91": "Intel UHD Graphics 630",
	"intel:9a49": "Intel Iris Xe Graphics",
	"intel:9a40": "Intel Iris Xe Graphics",
	"intel:4680": "Intel Iris Xe Graphics",
	"intel:a780": "Intel UHD Graphics 770",
	"intel:a781": "Intel UHD Graphics 770",
	"intel:a782": "Intel UHD Graphics 770",
	"intel:7d55": "Intel Arc A770",
	"intel:7d51": "Intel Arc A580",
	"amd:163f":   "AMD Radeon RX 6600",
	"amd:163e":   "AMD Radeon RX 6500 XT",
	"amd:73bf":   "AMD Radeon RX 6900 XT",
	"amd:73df":   "AMD Radeon RX 6800 XT",
	"amd:164e":   "AMD Radeon 740M",
	"amd:1681":   "AMD Radeon 780M",
	"amd:1636":   "AMD Radeon RX 6600 XT",
}

func knownPCIModel(vendor, deviceID string) string {
	dev := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(deviceID), "0x"))
	if dev == "" {
		return ""
	}
	return pciModelNames[vendor+":"+dev]
}

func classifyGPUType(vendor, name string) string {
	lower := strings.ToLower(name)
	if vendor == "nvidia" {
		return "dgpu"
	}
	if vendor == "intel" {
		if strings.Contains(lower, "arc a") || strings.Contains(lower, "arc b") || strings.Contains(lower, "discrete") {
			return "dgpu"
		}
		return "igpu"
	}
	if vendor == "amd" {
		if strings.Contains(lower, "radeon graphics") || strings.Contains(lower, "radeon(tm) graphics") ||
			strings.Contains(lower, "cezanne") || strings.Contains(lower, "raven") ||
			strings.Contains(lower, "renoir") || strings.Contains(lower, "picasso") ||
			strings.Contains(lower, "radeon 7") || strings.Contains(lower, "radeon 6") ||
			strings.Contains(lower, "radeon 8") ||
			(strings.Contains(lower, "vega") && !strings.Contains(lower, "rx")) {
			return "igpu"
		}
		return "dgpu"
	}
	return "dgpu"
}

func classifyVendor(text string) string {
	lower := strings.ToLower(text)
	switch {
	case strings.Contains(lower, "nvidia"):
		return "nvidia"
	case strings.Contains(lower, "amd") || strings.Contains(lower, "radeon") || strings.Contains(lower, "ati"):
		return "amd"
	case strings.Contains(lower, "intel"):
		return "intel"
	}
	return ""
}

func isVirtualAdapter(name string) bool {
	lower := strings.ToLower(name)
	for _, kw := range []string{
		"virtual", "todesk", "parsec", "microsoft basic", "remote display",
		"vmware", "virtualbox", "hyper-v", "citrix", "anydesk", "sunlogin",
		"spiced", "qxl", "llvmpipe", "swiftshader", "dummy", "wanvideo",
	} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func windowsGPUs() []gpuInfo {
	script := "$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_VideoController | ForEach-Object { \"{0}`t{1}\" -f $_.Name, $_.AdapterCompatibility }"
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "powershell", "-NoProfile", "-NonInteractive", "-Command", script)
	b, err := cmd.Output()
	if err != nil {
		return nil
	}
	var out []gpuInfo
	seen := map[string]bool{}
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 2)
		name := strings.TrimSpace(parts[0])
		if name == "" || isVirtualAdapter(name) {
			continue
		}
		compat := ""
		if len(parts) > 1 {
			compat = strings.TrimSpace(parts[1])
		}
		vendor := classifyVendor(name + " " + compat)
		if vendor == "" {
			continue
		}
		key := vendor + "|" + name
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, gpuInfo{Name: name, Vendor: vendor, Type: classifyGPUType(vendor, name)})
	}
	return out
}

func linuxGPUs() []gpuInfo {
	out := []gpuInfo{}
	seen := map[string]bool{}
	add := func(g gpuInfo) {
		if g.Name == "" {
			return
		}
		key := g.Vendor + "|" + g.Name
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, g)
	}
	if s, _, err := runCaptureTimeout(5*time.Second, "nvidia-smi", "--query-gpu=name", "--format=csv,noheader"); err == nil {
		for _, line := range strings.Split(s, "\n") {
			name := strings.TrimSpace(line)
			if name != "" {
				add(gpuInfo{Name: name, Vendor: "nvidia", Type: "dgpu"})
			}
		}
	}
	entries, _ := os.ReadDir("/sys/class/drm")
	for _, e := range entries {
		if !cardDirRE.MatchString(e.Name()) {
			continue
		}
		deviceDir := filepath.Join("/sys/class/drm", e.Name(), "device")
		vendor := normalizeVendor(readTrim(filepath.Join(deviceDir, "vendor")))
		if vendor == "" {
			continue
		}
		devID := readTrim(filepath.Join(deviceDir, "device"))
		name := lspciModel(filepath.Base(deviceDir))
		if name == "" {
			name = knownPCIModel(vendor, devID)
		}
		if name == "" {
			name = strings.ToUpper(vendor) + " 显卡 (" +
				strings.TrimPrefix(strings.ToLower(readTrim(filepath.Join(deviceDir, "vendor"))), "0x") + ":" +
				strings.TrimPrefix(strings.ToLower(devID), "0x") + ")"
		}
		add(gpuInfo{Name: name, Vendor: vendor, Type: classifyGPUType(vendor, name)})
	}
	return out
}

func detectGPUs() []gpuInfo {
	if runtime.GOOS == "windows" {
		return windowsGPUs()
	}
	return linuxGPUs()
}

func nvidiaDevicePresent() bool {
	if runtime.GOOS != "linux" {
		return true
	}
	if hits, _ := filepath.Glob("/dev/nvidia*"); len(hits) > 0 {
		return true
	}
	_, err := exec.LookPath("nvidia-smi")
	return err == nil
}

// assignGPUIDs 给识别到的每块显卡分配稳定 ID（<vendor>:<type>:<序号>）。
// 同一 vendor+type 有多块卡时用序号区分（如双独显 nvidia:dgpu:0 / nvidia:dgpu:1）。
func assignGPUIDs(gpus []gpuInfo) {
	counts := map[string]int{}
	for i := range gpus {
		key := gpus[i].Vendor + ":" + gpus[i].Type
		n := counts[key]
		counts[key] = n + 1
		gpus[i].ID = fmt.Sprintf("%s:%d", key, n)
	}
}

func gpuLookup(gpus []gpuInfo, vendor, typ string) (gpuInfo, bool) {
	for _, g := range gpus {
		if g.Vendor == vendor && (typ == "" || g.Type == typ) {
			return g, true
		}
	}
	for _, g := range gpus {
		if g.Vendor == vendor {
			return g, true
		}
	}
	return gpuInfo{}, false
}

// gpuRefOf 按 vendor/type 找第一块匹配的显卡，返回它的 ID、型号与类型。
func gpuRefOf(gpus []gpuInfo, vendor, typ string) (id, name, gtype string) {
	if g, ok := gpuLookup(gpus, vendor, typ); ok {
		return g.ID, g.Name, g.Type
	}
	return "", "", ""
}

func markGPUAvailable(gpus []gpuInfo, vendor, encoder string) {
	for i := range gpus {
		if gpus[i].Vendor == vendor && (!gpus[i].Available || gpus[i].Encoder == "") {
			gpus[i].Available = true
			gpus[i].Encoder = encoder
			return
		}
	}
}

func cpuEncoderChoices() []encoderChoice {
	crf := strconv.Itoa(transcodeCRF())
	encs := ffmpegEncoderList()
	var out []encoderChoice
	if strings.Contains(encs, "libx265") {
		out = append(out, encoderChoice{
			Name: "libx265", Label: "CPU 软件", IsCPU: true,
			ProbeArgs: []string{"-c:v", "libx265", "-preset", "ultrafast", "-crf", "24", "-pix_fmt", "yuv420p"},
			Args:      []string{"-c:v", "libx265", "-preset", transcodePreset(), "-crf", crf, "-pix_fmt", "yuv420p", "-x265-params", "log-level=error", "-tag:v", "hvc1"},
			MergeArgs: []string{"-c:v", "libx265", "-preset", "ultrafast", "-crf", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
		})
	}
	if strings.Contains(encs, "libkvazaar") {
		out = append(out, encoderChoice{
			Name: "libkvazaar", Label: "CPU 软件（Kvazaar）", IsCPU: true,
			ProbeArgs: []string{"-c:v", "libkvazaar", "-preset", "ultrafast", "-qp", "24", "-pix_fmt", "yuv420p"},
			Args:      []string{"-c:v", "libkvazaar", "-preset", "ultrafast", "-qp", crf, "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
			MergeArgs: []string{"-c:v", "libkvazaar", "-preset", "ultrafast", "-qp", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
		})
	}
	if len(out) == 0 {
		out = append(out, encoderChoice{
			Name: "libx265", Label: "CPU 软件", IsCPU: true,
			ProbeArgs: []string{"-c:v", "libx265", "-preset", "ultrafast", "-crf", "24", "-pix_fmt", "yuv420p"},
			Args:      []string{"-c:v", "libx265", "-preset", transcodePreset(), "-crf", crf, "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
			MergeArgs: []string{"-c:v", "libx265", "-preset", "ultrafast", "-crf", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
		})
	}
	return out
}

// buildTranscodePlan 自动识别核显/独显型号，逐个做真编探测，
// 按「独显硬件 → 核显硬件 → CPU」排序，硬件不可用时自然落到 CPU。
// 管理台指定了某块显卡（TranscodeDevice）时只保留该卡的候选，再以 CPU 兜底；
// 指定卡当前不可用（换硬件/驱动未就绪）则回退自动顺序并在状态里标明。
func buildTranscodePlan() *transcodePlan {
	gpus := detectGPUs()
	assignGPUIDs(gpus)
	if transcodeMode() == transcodeModeCPU {
		chain := cpuEncoderChoices()
		log.Printf("[transcode] 已选择 CPU 软件转码，识别显卡 %d 块（硬件加速未启用）", len(gpus))
		return &transcodePlan{GPUs: gpus, Chain: chain}
	}
	encs := ffmpegEncoderList()
	dri := driRenderNodes()
	var dgpu, igpu []encoderChoice

	if strings.Contains(encs, "hevc_nvenc") && nvidiaDevicePresent() {
		gid, name, typ := gpuRefOf(gpus, "nvidia", "dgpu")
		c := encoderChoice{
			Name: "hevc_nvenc", Label: "NVIDIA NVENC", Vendor: "nvidia", GPUID: gid, GPUName: name, GPUType: typ,
			ProbeArgs: []string{"-c:v", "hevc_nvenc", "-preset", "p4", "-cq", "24", "-pix_fmt", "yuv420p"},
			Args:      []string{"-c:v", "hevc_nvenc", "-preset", "p4", "-cq", strconv.Itoa(transcodeCRF()), "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
			MergeArgs: []string{"-c:v", "hevc_nvenc", "-preset", "p4", "-cq", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
		}
		if probeEncoder(c) {
			dgpu = append(dgpu, c)
			markGPUAvailable(gpus, "nvidia", c.Name)
		}
	}

	if strings.Contains(encs, "hevc_amf") {
		gid, name, typ := gpuRefOf(gpus, "amd", "")
		for _, variant := range []struct{ probe, args, merge []string }{
			{
				probe: []string{"-c:v", "hevc_amf", "-usage", "transcoding", "-quality", "balanced", "-rc", "cqp", "-qp_i", "24", "-qp_p", "24", "-pix_fmt", "yuv420p"},
				args:  []string{"-c:v", "hevc_amf", "-usage", "transcoding", "-quality", "balanced", "-rc", "cqp", "-qp_i", strconv.Itoa(transcodeCRF()), "-qp_p", strconv.Itoa(transcodeCRF()), "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
				merge: []string{"-c:v", "hevc_amf", "-usage", "transcoding", "-quality", "balanced", "-rc", "cqp", "-qp_i", "21", "-qp_p", "21", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
			},
			{
				probe: []string{"-c:v", "hevc_amf", "-quality", "balanced", "-pix_fmt", "yuv420p"},
				args:  []string{"-c:v", "hevc_amf", "-quality", "balanced", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
				merge: []string{"-c:v", "hevc_amf", "-quality", "balanced", "-pix_fmt", "yuv420p", "-tag:v", "hvc1"},
			},
		} {
			c := encoderChoice{
				Name: "hevc_amf", Label: "AMD AMF", Vendor: "amd", GPUID: gid, GPUName: name, GPUType: typ,
				ProbeArgs: variant.probe, Args: variant.args, MergeArgs: variant.merge,
			}
			if probeEncoder(c) {
				if typ == "igpu" {
					igpu = append(igpu, c)
				} else {
					dgpu = append(dgpu, c)
				}
				markGPUAvailable(gpus, "amd", c.Name)
				break
			}
		}
	}

	if strings.Contains(encs, "hevc_qsv") && (runtime.GOOS != "linux" || len(dri) > 0) {
		gid, name, typ := gpuRefOf(gpus, "intel", "igpu")
		c := encoderChoice{
			Name: "hevc_qsv", Label: "Intel QSV", Vendor: "intel", GPUID: gid, GPUName: name, GPUType: typ,
			VF:        []string{"format=nv12"},
			ProbeArgs: []string{"-c:v", "hevc_qsv", "-global_quality", "24", "-pix_fmt", "nv12"},
			Args:      []string{"-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", strconv.Itoa(transcodeCRF()), "-pix_fmt", "nv12", "-tag:v", "hvc1"},
			MergeArgs: []string{"-c:v", "hevc_qsv", "-preset", "medium", "-global_quality", "21", "-look_ahead", "0", "-g", "60", "-bf", "3", "-pix_fmt", "nv12", "-tag:v", "hvc1"},
		}
		if probeEncoder(c) {
			igpu = append(igpu, c)
			markGPUAvailable(gpus, "intel", c.Name)
		}
	}

	if strings.Contains(encs, "hevc_vaapi") {
		for _, node := range dri {
			vendor := vendorOfRenderNode(node)
			slot := pciSlotOfDRMNode(node)
			name := lspciModel(slot)
			if name == "" {
				name = knownPCIModel(vendor, readTrim("/sys/class/drm/"+node+"/device/device"))
			}
			typ := classifyGPUType(vendor, name)
			gid, _, _ := gpuRefOf(gpus, vendor, typ)
			c := encoderChoice{
				Name: "hevc_vaapi", Label: "VAAPI（" + node + "）", Vendor: vendor, GPUID: gid, GPUName: name, GPUType: typ,
				PreArgs:   []string{"-init_hw_device", "vaapi=va:" + node, "-filter_hw_device", "va"},
				VF:        []string{"format=nv12", "hwupload"},
				ProbeArgs: []string{"-c:v", "hevc_vaapi", "-qp", "24"},
				Args:      []string{"-c:v", "hevc_vaapi", "-qp", strconv.Itoa(transcodeCRF()), "-tag:v", "hvc1"},
				MergeArgs: []string{"-c:v", "hevc_vaapi", "-qp", "24", "-profile:v", "main", "-tag:v", "hvc1"},
			}
			if probeEncoder(c) {
				if typ == "dgpu" {
					dgpu = append(dgpu, c)
				} else {
					igpu = append(igpu, c)
				}
				markGPUAvailable(gpus, vendor, c.Name)
			}
		}
	}

	allHW := append(append([]encoderChoice{}, dgpu...), igpu...)
	sel := selectedTranscodeDevice()
	deviceMissing := false
	var hw []encoderChoice
	if sel != "" {
		for _, c := range allHW {
			if c.GPUID == sel {
				hw = append(hw, c)
			}
		}
		if len(hw) == 0 {
			// 指定的显卡没探测到可用编码器：回退自动顺序，状态里提示
			deviceMissing = true
			hw = allHW
			log.Printf("[transcode] 指定显卡 %s 当前不可用，回退自动选择", sel)
		} else {
			log.Printf("[transcode] 指定显卡 %s，候选编码器 %d 个", sel, len(hw))
		}
	} else {
		hw = allHW
	}
	chain := append(hw, cpuEncoderChoices()...)
	labels := make([]string, 0, len(chain))
	for _, c := range chain {
		labels = append(labels, c.Name)
	}
	log.Printf("[transcode] 识别显卡 %d 块，编码回退链：%s", len(gpus), strings.Join(labels, " → "))
	return &transcodePlan{GPUs: gpus, Chain: chain, Device: sel, DeviceMissing: deviceMissing}
}

func currentTranscodePlan() *transcodePlan {
	transcodeCacheMu.Lock()
	defer transcodeCacheMu.Unlock()
	if transcodeCache == nil {
		transcodeCache = buildTranscodePlan()
	}
	return transcodeCache
}

func hevcEncoderList() []encoderChoice {
	return append([]encoderChoice{}, currentTranscodePlan().Chain...)
}

func cpuEncoderChoice() encoderChoice {
	return hevcEncoderList()[len(hevcEncoderList())-1]
}

func gpuTypeLabel(t string) string {
	if t == "igpu" {
		return "核显"
	}
	return "独显"
}

func encoderChoiceLabel(c encoderChoice) string {
	if c.IsCPU {
		return "CPU 软件 · " + c.Name
	}
	if c.GPUName != "" {
		return c.GPUName + "（" + gpuTypeLabel(c.GPUType) + "）· " + c.Name
	}
	return c.Label + " · " + c.Name
}

func transcodeActiveLabel() string {
	chain := hevcEncoderList()
	return encoderChoiceLabel(chain[0])
}

func transcodeStatusCurrent() transcodeStatus {
	plan := currentTranscodePlan()
	first := plan.Chain[0]
	st := transcodeStatus{
		Enabled:       transcodeEnabled(),
		Mode:          transcodeMode(),
		Device:        plan.Device,
		GPUs:          plan.GPUs,
		Encoder:       first.Name,
		EncoderLabel:  encoderChoiceLabel(first),
		IsCPU:         first.IsCPU,
		DeviceMissing: plan.DeviceMissing,
	}
	if plan.DeviceMissing {
		fallback := "自动选择"
		if first.IsCPU {
			fallback = " CPU 软件转码"
		}
		st.Reason = "指定的显卡 " + plan.Device + " 当前不可用（驱动未就绪或系统识别不到），已回退" + fallback
	}
	if first.IsCPU && st.Reason == "" {
		switch {
		case transcodeMode() == transcodeModeCPU:
			st.Reason = "已选择 CPU 软件转码（硬件加速未启用）"
		case !ffmpegAvailable():
			st.Reason = "ffmpeg 自动下载失败，无法启用硬件转码，当前使用 CPU 软件转码"
		case len(plan.GPUs) == 0:
			st.Reason = "未识别到核显或独显，当前使用 CPU 软件转码"
		default:
			st.Reason = "显卡硬件编码器不可用（驱动未就绪或 ffmpeg 不支持），已自动切换 CPU 软件转码"
		}
	}
	return st
}

// encoderVFArgs 把硬件方案要求的像素格式/上传滤镜追加到调用方已有滤镜链后。
func encoderVFArgs(c encoderChoice, base []string) []string {
	if len(base) == 0 && len(c.VF) == 0 {
		return nil
	}
	vf := append(append([]string{}, base...), c.VF...)
	return []string{"-vf", strings.Join(vf, ",")}
}

// withEncoderPreArgs 把 -init_hw_device 等参数放到 -i 之前。
func withEncoderPreArgs(c encoderChoice, args []string) []string {
	if len(c.PreArgs) == 0 {
		return args
	}
	return append(append([]string{}, c.PreArgs...), args...)
}
