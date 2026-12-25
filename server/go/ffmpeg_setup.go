package main

import (
	"archive/zip"
	"compress/gzip"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const ffmpegStaticVersion = "b6.1.1"

// ensureFFmpeg 保证后端能调用 ffmpeg / ffprobe：
// 优先用系统 PATH，其次 server/bin 本地缓存，都没有时从国内加速源自动下载。
func ensureFFmpeg() {
	if os.Getenv("VEYRA_FFMPEG_AUTO_DOWNLOAD") == "0" {
		log.Printf("[ffmpeg] 已通过 VEYRA_FFMPEG_AUTO_DOWNLOAD=0 关闭自动下载")
		return
	}
	_, ffmpegErr := exec.LookPath("ffmpeg")
	_, ffprobeErr := exec.LookPath("ffprobe")
	if ffmpegErr == nil && ffprobeErr == nil {
		log.Printf("[ffmpeg] 使用系统 PATH 中的 ffmpeg / ffprobe")
		return
	}

	binDir := filepath.Join(serverDir(), "bin")
	_ = os.MkdirAll(binDir, 0o755)
	ffmpegName, ffprobeName := "ffmpeg", "ffprobe"
	if runtime.GOOS == "windows" {
		ffmpegName += ".exe"
		ffprobeName += ".exe"
	}
	ffmpegPath := filepath.Join(binDir, ffmpegName)
	ffprobePath := filepath.Join(binDir, ffprobeName)

	if ffmpegErr != nil && fileExists(ffmpegPath) && fileExists(ffprobePath) {
		prependBinPath(binDir)
		log.Printf("[ffmpeg] 使用本地缓存 %s", binDir)
		return
	}

	// 国内加速源一：npmmirror 的 ffmpeg-static 单文件 gzip 包（约 29MB/个，含全平台与 NVENC/AMF/QSV）。
	if err := fetchNPMMirror(ffmpegErr != nil, ffprobeErr != nil, ffmpegPath, ffprobePath); err == nil {
		prependBinPath(binDir)
		log.Printf("[ffmpeg] 已从国内镜像下载 ffmpeg / ffprobe 到 %s", binDir)
		return
	} else {
		log.Printf("[ffmpeg] 国内镜像下载失败：%v", err)
	}

	// 国内加速源二：ghproxy 转发 BtbN GPL 全量包（zip，含 ffmpeg/ffprobe）。
	if err := fetchBtbN(ffmpegErr != nil, ffprobeErr != nil, binDir, ffmpegName, ffprobeName); err == nil {
		prependBinPath(binDir)
		log.Printf("[ffmpeg] 已从备用镜像下载 ffmpeg / ffprobe 到 %s", binDir)
		return
	} else {
		log.Printf("[ffmpeg] 备用镜像下载失败：%v", err)
	}
	log.Printf("[ffmpeg] 自动下载未成功；若需手动安装，请把 ffmpeg / ffprobe 放入 PATH 或 %s", binDir)
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir() && st.Size() > 0
}

func prependBinPath(dir string) {
	cur := os.Getenv("PATH")
	if strings.Contains(cur, dir) {
		return
	}
	_ = os.Setenv("PATH", dir+string(os.PathListSeparator)+cur)
}

func staticPlatformKey() string {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "windows/amd64":
		return "win32-x64"
	case "linux/amd64":
		return "linux-x64"
	case "linux/arm64":
		return "linux-arm64"
	case "linux/arm":
		return "linux-arm"
	case "darwin/amd64":
		return "darwin-x64"
	case "darwin/arm64":
		return "darwin-arm64"
	}
	return ""
}

func downloadToFile(url, dst string, timeout time.Duration) (int64, error) {
	resp, err := (&http.Client{Timeout: timeout}).Get(url)
	if err != nil {
		// 代理不可用时尝试直连（国内镜像通常本身就能直连）。
		log.Printf("[ffmpeg] 代理下载失败，尝试直连：%v", err)
		direct := &http.Client{Timeout: timeout, Transport: &http.Transport{Proxy: nil}}
		resp, err = direct.Get(url)
		if err != nil {
			return 0, err
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("HTTP %d (%s)", resp.StatusCode, url)
	}
	tmp := dst + ".part"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return 0, err
	}
	start := time.Now()
	n, err := io.Copy(f, resp.Body)
	cerr := f.Close()
	if err != nil || cerr != nil {
		_ = os.Remove(tmp)
		if err != nil {
			return 0, err
		}
		return 0, cerr
	}
	if n < 1024*1024 {
		_ = os.Remove(tmp)
		return 0, fmt.Errorf("下载文件过小（%d 字节）", n)
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return 0, err
	}
	secs := time.Since(start).Seconds()
	log.Printf("[ffmpeg] 下载完成 %s（%.1fMB，%.1fs）", filepath.Base(dst), float64(n)/1048576, secs)
	return n, nil
}

func gunzipFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	gz, err := gzip.NewReader(in)
	if err != nil {
		in.Close()
		return err
	}
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		gz.Close()
		in.Close()
		return err
	}
	n, err := io.Copy(out, gz)
	cerr := out.Close()
	gz.Close()
	in.Close() // Windows 需先关闭句柄才能删除压缩包
	_ = os.Remove(src)
	if err != nil {
		return err
	}
	if cerr != nil {
		return cerr
	}
	if n < 1024*1024 {
		_ = os.Remove(dst)
		return fmt.Errorf("解压后文件过小（%d 字节）", n)
	}
	return nil
}

func fetchNPMMirror(needFFmpeg, needFFprobe bool, ffmpegPath, ffprobePath string) error {
	key := staticPlatformKey()
	if key == "" {
		return fmt.Errorf("不支持的平台 %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	base := "https://registry.npmmirror.com/-/binary/ffmpeg-static/" + ffmpegStaticVersion + "/"
	jobs := []struct{ url, dst string }{}
	if needFFmpeg {
		jobs = append(jobs, struct{ url, dst string }{base + "ffmpeg-" + key + ".gz", ffmpegPath})
	}
	if needFFprobe {
		jobs = append(jobs, struct{ url, dst string }{base + "ffprobe-" + key + ".gz", ffprobePath})
	}
	for _, j := range jobs {
		gz := j.dst + ".gz"
		if _, err := downloadToFile(j.url, gz, 5*time.Minute); err != nil {
			return err
		}
		if err := gunzipFile(gz, j.dst); err != nil {
			return err
		}
	}
	return nil
}

func btbNZipAsset() string {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "windows/amd64":
		return "ffmpeg-master-latest-win64-gpl.zip"
	case "linux/amd64":
		return "ffmpeg-master-latest-linux64-gpl.zip"
	case "linux/arm64":
		return "ffmpeg-master-latest-linuxarm64-gpl.zip"
	}
	return ""
}

func fetchBtbN(needFFmpeg, needFFprobe bool, binDir, ffmpegName, ffprobeName string) error {
	asset := btbNZipAsset()
	if asset == "" {
		return fmt.Errorf("备用镜像不支持 %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	url := "https://ghproxy.net/https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/" + asset
	zipPath := filepath.Join(binDir, "ffmpeg-dl.zip")
	if _, err := downloadToFile(url, zipPath, 10*time.Minute); err != nil {
		return err
	}
	defer os.Remove(zipPath)
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	gotFFmpeg, gotFFprobe := false, false
	for _, f := range zr.File {
		base := filepath.Base(f.Name)
		if base != ffmpegName && base != ffprobeName {
			continue
		}
		if base == ffmpegName && !needFFmpeg {
			continue
		}
		if base == ffprobeName && !needFFprobe {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		out, err := os.OpenFile(filepath.Join(binDir, base), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			rc.Close()
			return err
		}
		_, err = io.Copy(out, rc)
		cerr := out.Close()
		rc.Close()
		if err != nil || cerr != nil {
			return fmt.Errorf("解压 %s 失败", base)
		}
		if base == ffmpegName {
			gotFFmpeg = true
		} else {
			gotFFprobe = true
		}
	}
	if (!needFFmpeg || gotFFmpeg) && (!needFFprobe || gotFFprobe) {
		return nil
	}
	return fmt.Errorf("压缩包内未找到 ffmpeg/ffprobe")
}
