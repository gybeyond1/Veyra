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
	exempt := false
	if settingsStore != nil && settingsStore.get().PrivateOtpExemptShared {
		exempt = u.Role == "admin" || u.Role == "vip" || u.HuangguoUnlocked
	}
	return map[string]any{
		"id": u.ID, "username": u.Username, "avatar": u.Avatar,
		"createdAt": u.CreatedAt, "role": u.Role, "huangguoUnlocked": u.HuangguoUnlocked,
		// 桌面/电视端据此决定进私密源弹不弹窗；最终判定仍在 /api/otp/verify 按开关+角色做
		"privateOtpExempt": exempt,
	}
}

// ---------- 设置 ----------
type settingsData struct {
	RegisterOpen bool `json:"registerOpen"`
	// TranscodeEnabled 管理员面板「重新编码」开关（issue #35）：默认开=现行行为，
	// 存量 settings.json 缺字段时靠 newStore 默认值打底保留 true，显式 false 才关。
	TranscodeEnabled bool `json:"transcodeEnabled"`
	// PrivateOtpExemptShared 管理员面板「桌面/电视管理员免动态码」开关（issue #39）：
	// 默认关=现行规矩（电脑/电视非纯私人设备，管理员每次启动也要验码）；
	// 开了之后桌面/电视端管理员/特权组/已解锁账号进私密源免码，普通账号照旧验。
	PrivateOtpExemptShared bool            `json:"privateOtpExemptShared"`
	// MergeQP 合并核显重编 QP（2027-01-01 Gy 拍板）：默认 34，管理员面板可调，
	// 值越小画质越高体积越大。存量 settings.json 缺字段时 normalizeSettings 补 34。
	MergeQP int `json:"mergeQP"`
	BackendProxy           string          `json:"backendProxy"`
	DownloadChannels       map[string]bool `json:"downloadChannels"`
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
	if s.MergeQP < 18 || s.MergeQP > 40 {
		s.MergeQP = 34
	}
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
	OS         string       `json:"os,omitempty"` // 374 desktop 区分 win32/linux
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
	// AppSource 这集走红果 App 源取流成功。落盘持久化：以前只记内存 map，
	// 容器重启后计数清零，detail 显示「红果 App 源 108/300」与实际不符（379）。
	AppSource bool `json:"appSource,omitempty"`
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
	// KeepEpisodes 用户点合并时「合并后保留分集」的选择，持久化落盘：
	// 合并被中断后重触发/重试未再传选择时沿用它，不回落全局默认
	// （2026-12-28 Gy 报：未勾保留、重触发走了默认保留，分集没删）。
	// nil=从未选过，用服务端默认。
	KeepEpisodes *bool `json:"keepEpisodes,omitempty"`
	// MergeAfterDownload 下载弹窗「下载完合并」：全集下完自动合并，
	// DeleteEpisodesAfterMerge「合并完删除分集」（依赖前者）。
	// 选择落任务持久化，重试/重触发沿用，不回落默认（374）。
	MergeAfterDownload       bool `json:"mergeAfterDownload,omitempty"`
	DeleteEpisodesAfterMerge bool `json:"deleteEpisodesAfterMerge,omitempty"`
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
