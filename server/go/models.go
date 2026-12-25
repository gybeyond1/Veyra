package main

import "sync"

// ---------- 账号 ----------
type userRecord struct {
	ID               string `json:"id"`
	Username         string `json:"username"`
	Password         string `json:"password"` // scrypt hex
	Salt             string `json:"salt"`
	PasswordPlain    string `json:"passwordPlain"`
	Device           string `json:"device"`
	Avatar           any    `json:"avatar"` // null 或 "/api/avatar/<id>.jpg?v=<ts>"
	Role             string `json:"role"`
	CreatedAt        int64  `json:"createdAt"`
	UpdatedAt        int64  `json:"updatedAt"`
	HuangguoUnlocked bool   `json:"huangguoUnlocked"`
}

type sessionRecord struct {
	UserID    string `json:"userId"`
	CreatedAt int64  `json:"createdAt"`
	LastSeen  int64  `json:"lastSeen"`
}

func publicUser(u *userRecord) map[string]any {
	return map[string]any{
		"id": u.ID, "username": u.Username, "avatar": u.Avatar,
		"createdAt": u.CreatedAt, "role": u.Role, "huangguoUnlocked": u.HuangguoUnlocked,
	}
}

// ---------- 设置 ----------
type settingsData struct {
	RegisterOpen     bool            `json:"registerOpen"`
	BackendProxy     string          `json:"backendProxy"`
	DownloadChannels map[string]bool `json:"downloadChannels"`
	TranscodeEnabled bool            `json:"transcodeEnabled"`
	TranscodeMode    string          `json:"transcodeMode"`   // hardware | cpu
	TranscodeDevice  string          `json:"transcodeDevice"` // 指定显卡 ID（<vendor>:<type>:<序号>），留空/auto = 自动
	HGFetchURL       string          `json:"hgFetchURL"`      // 远程取流服务地址，留空 = 本机默认
}

var downloadChannelNames = []string{"android", "desktop", "linux", "ios"} // 332 起 Linux 单包单渠道，不再分架构

func defaultDownloadChannels() map[string]bool {
	m := make(map[string]bool, len(downloadChannelNames))
	for _, ch := range downloadChannelNames {
		m[ch] = true
	}
	return m
}

// normalizeSettings 补齐缺失渠道（存量 settings 只有部分渠道时其余默认开），剔除未知渠道。
func normalizeSettings(s *settingsData) {
	if s.DownloadChannels == nil {
		s.DownloadChannels = map[string]bool{}
	}
	valid := map[string]bool{}
	for _, ch := range downloadChannelNames {
		valid[ch] = true
		if _, ok := s.DownloadChannels[ch]; !ok {
			s.DownloadChannels[ch] = true
		}
	}
	for ch := range s.DownloadChannels {
		if !valid[ch] {
			delete(s.DownloadChannels, ch)
		}
	}
	if !validTranscodeMode(s.TranscodeMode) {
		s.TranscodeMode = transcodeModeHardware
	}
	if !validTranscodeDevice(s.TranscodeDevice) {
		s.TranscodeDevice = ""
	} else {
		s.TranscodeDevice = normalizeTranscodeDevice(s.TranscodeDevice)
	}
}

// ---------- OTP ----------
type otpData struct {
	Secret    string `json:"secret"`
	LastReset int64  `json:"lastReset"`
	BoundAt   *int64 `json:"boundAt"`
}

// ---------- 设备/投屏 ----------
type deviceRecord struct {
	ID         string       `json:"id"`
	UserID     string       `json:"userId"`
	Username   string       `json:"username"`
	Name       string       `json:"name"`
	Model      string       `json:"model"`
	Brand      string       `json:"brand"`
	Platform   string       `json:"platform"`
	AppVersion string       `json:"appVersion"`
	CreatedAt  int64        `json:"createdAt"`
	LastSeen   int64        `json:"lastSeen"`
	LAN        any          `json:"lan"`
	Tasks      []deviceTask `json:"tasks"`
	Remotes    []any        `json:"remotes,omitempty"`
}

type deviceTask struct {
	ID           string `json:"id"`
	Title        string `json:"title"`
	Cover        string `json:"cover"`
	Status       string `json:"status"`
	Percent      int    `json:"percent"`
	DoneCount    int    `json:"doneCount"`
	TotalCount   int    `json:"totalCount"`
	EpisodeCount int    `json:"episodeCount"`
	Merged       bool   `json:"merged"`
	Episodes     []int  `json:"episodes,omitempty"` // 已落盘分集真实集号，未合并跨设备逐集播
}

type commandRecord struct {
	ID          string         `json:"id"`
	DeviceID    string         `json:"deviceId"`
	UserID      string         `json:"userId"`
	Username    string         `json:"username"`
	Type        string         `json:"type"`   // cast | download
	Status      string         `json:"status"` // pending | delivered | done | failed
	Payload     map[string]any `json:"payload"`
	CreatedAt   int64          `json:"createdAt"`
	UpdatedAt   int64          `json:"updatedAt"`
	DeliveredAt int64          `json:"deliveredAt"`
	Error       string         `json:"error"`
}

type revokeRecord struct {
	UserID string `json:"userId"`
	At     int64  `json:"at"`
}

type devicesData struct {
	Devices  map[string]*deviceRecord `json:"devices"`
	Commands []*commandRecord         `json:"commands"`
	Revoked  map[string]*revokeRecord `json:"revoked"`
}

// ---------- 下载 ----------
type episodeItem struct {
	Index   int      `json:"index"`
	URL     string   `json:"url,omitempty"`
	Key     string   `json:"key,omitempty"`
	AltURLs []string `json:"altUrls,omitempty"`
	Failed  bool     `json:"failed,omitempty"`
	Error   string   `json:"error,omitempty"`
	OK      bool     `json:"_ok,omitempty"`
}

type taskProgress struct {
	Phase   string `json:"phase"`
	Episode int    `json:"episode"`
	Total   int    `json:"total"`
	Percent int    `json:"percent"`
	Detail  string `json:"detail"`
}

type failedEpisode struct {
	Index int    `json:"index"`
	Error string `json:"error"`
}

type uploadState struct {
	StorageID   string `json:"storageId"`
	StorageName string `json:"storageName"`
	UserID      string `json:"userId"`
	Status      string `json:"status"` // pending | uploading | done | failed
	StartedAt   int64  `json:"startedAt,omitempty"`
	FinishedAt  int64  `json:"finishedAt,omitempty"`
	URL         string `json:"url,omitempty"`
	Error       string `json:"error,omitempty"`
}

type downloadTask struct {
	ID             string          `json:"id"`
	Source         string          `json:"source"`
	Site           string          `json:"site,omitempty"` // 私密五源 id（huangju/jinguoduanju/cloudfront/huangguoai/dsd），旧任务为空
	Title          string          `json:"title"`
	SeriesID       string          `json:"seriesId"`
	Cover          string          `json:"cover"`
	Episodes       []*episodeItem  `json:"episodes"`
	Status         string          `json:"status"` // queued|downloading|ready|merging|done|failed|canceled
	Owner          string          `json:"owner"`
	Output         string          `json:"output"`
	FailedEpisodes []failedEpisode `json:"failedEpisodes"`
	Progress       taskProgress    `json:"progress"`
	CreatedAt      int64           `json:"createdAt"`
	UpdatedAt      int64           `json:"updatedAt"`
	Error          string          `json:"error"`
	Upload         *uploadState    `json:"upload"`
	LocalImport    bool            `json:"localImport,omitempty"`
	LocalDir       string          `json:"localDir,omitempty"`
	LocalSeason    string          `json:"localSeason,omitempty"`
}

type downloadsData struct {
	Tasks map[string]*downloadTask `json:"tasks"`
}

// ---------- 存储 ----------
type storageRecord struct {
	ID        string `json:"id"`
	UserID    string `json:"userId"`
	Name      string `json:"name"`
	Type      string `json:"type"` // local | webdav | ftp | smb
	URL       string `json:"url"`
	Username  string `json:"username"`
	Password  string `json:"pass"`
	Cleanup   bool   `json:"cleanup"`
	CreatedAt int64  `json:"createdAt"`
}

type storagesData struct {
	Storages map[string]*storageRecord `json:"storages"`
}

// ---------- 鉴权上下文 ----------
type actorInfo struct {
	Owner   string
	IsAdmin bool
	UserID  string
	User    *userRecord
}

var _ = sync.Mutex{}
