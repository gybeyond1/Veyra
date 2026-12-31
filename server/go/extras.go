package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// 片单同步 / 剧集预约：账号级，四端共用。对齐 Node index.js 的 /api/library 与 /api/reservations。

const (
	maxLibraryPayload = 2 << 20 // 2MB
	reservationTTLMS  = 10 * 60 * 1000
)

var (
	reservationCheckCache = map[string]reservationCheck{}
	reservationCheckOrder []string
	resCheckMu            = &sync.Mutex{}
)

/*
UGC 合集分集登记表（原版 hongguo-app.js albumVids）：合集分集取流时要按 PUGC

	分组（1001）+ video_id_type=1，按普通短剧语义（1004）请求只会回 101000 或
	200+空正文——表现就是「详情有 10 集，点哪集都播不了」。详情走 albumInfo 时
	把这些 vid 记下来，取流就能自动换语义。
*/
const albumVidLimit = 4000

var (
	albumVids     = map[string]bool{}
	albumVidOrder []string
	albumVidMu    = &sync.Mutex{}
	reAlbumVidID  = regexp.MustCompile(`^\d{4,25}$`)
)

func markAlbumVids(vids []string) {
	albumVidMu.Lock()
	defer albumVidMu.Unlock()
	for _, vid := range vids {
		id := strings.TrimSpace(vid)
		if !reAlbumVidID.MatchString(id) || albumVids[id] {
			continue
		}
		albumVids[id] = true
		albumVidOrder = append(albumVidOrder, id)
	}
	for len(albumVids) > albumVidLimit && len(albumVidOrder) > 0 {
		oldest := albumVidOrder[0]
		albumVidOrder = albumVidOrder[1:]
		delete(albumVids, oldest)
	}
}

func isAlbumVid(vid string) bool {
	albumVidMu.Lock()
	defer albumVidMu.Unlock()
	return albumVids[strings.TrimSpace(vid)]
}

type reservationCheck struct {
	At        int64
	Available bool
	NewID     string // 标题兜底命中的可播 id（与原预约 id 不同时迁移到它）
	Cover     string
}

// 预约路由统一在此注册（check 曾在 main.go 先注册覆盖本文件旧版，旧版把
// notifiedAt 写在深拷贝上不落盘；现检测逻辑已统一，main.go 不再重复注册，
// check/ack 在此注册即生效，勿再在别处加同路径路由——先注册者胜）。
func registerExtrasRoutes(r *router) {
	r.GET("/api/library", handleLibraryGet)
	r.PUT("/api/library", handleLibraryPut)
	r.GET("/api/reservations", handleReservationsList)
	r.POST("/api/reservations", handleReservationsAdd)
	r.DELETE("/api/reservations", handleReservationsDelete)
	r.POST("/api/reservations/check", handleReservationsCheck)
	r.POST("/api/reservations/ack", handleReservationsAck)
	r.POST("/api/reservations/available", handleReservationAvailable)
	r.POST("/api/reservations/download", handleReservationDownload)
	r.DELETE("/api/reservations/download", handleReservationDownloadCancel)
	r.GET("/login-poster-:n.jpg", handleLoginPoster)
}

func validLibrarySource(s string) bool {
	return s == "hongguo" || s == "huangguo"
}

func handleLibraryGet(c *Ctx) {
	if !auth(c) {
		return
	}
	source := strings.TrimSpace(c.query("source"))
	if !validLibrarySource(source) {
		jsonErr(c, 400, "无效内容来源")
		return
	}
	uid := c.User.ID
	payload := map[string]any{}
	all := libraryStore.get()
	if m := asMap(all[uid]); m != nil {
		if row := asMap(m[source]); row != nil {
			if p := asMap(row["payload"]); p != nil {
				payload = p
			}
		}
	}
	jsonOK(c, map[string]any{"payload": payload})
}

func handleLibraryPut(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		Source  string         `json:"source"`
		Payload map[string]any `json:"payload"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if !validLibrarySource(body.Source) {
		jsonErr(c, 400, "无效内容来源")
		return
	}
	if body.Payload == nil {
		jsonErr(c, 400, "片单数据无效")
		return
	}
	raw, err := json.Marshal(body.Payload)
	if err != nil || len(raw) > maxLibraryPayload {
		jsonErr(c, 400, "片单数据过大")
		return
	}
	uid := c.User.ID
	now := nowMs()
	var updatedAt int64
	_ = libraryStore.update(func(all *map[string]any) error {
		m := asMap((*all)[uid])
		if m == nil {
			m = map[string]any{}
			(*all)[uid] = m
		}
		m[body.Source] = map[string]any{"updatedAt": now, "payload": body.Payload}
		updatedAt = now
		return nil
	})
	jsonOK(c, map[string]any{"synced": true, "updatedAt": updatedAt})
}

func reservationKey(source, id string) string {
	if source == "" {
		source = "hongguo"
	}
	return source + "|" + id
}

func reservationItems(uid string) []any {
	all := reservStore.get()
	bucket := asMap(all[uid])
	items := []any{}
	for _, v := range bucket {
		items = append(items, v)
	}
	sort.Slice(items, func(i, j int) bool {
		return toInt64(asMap(items[i])["addedAt"]) > toInt64(asMap(items[j])["addedAt"])
	})
	return items
}

func handleReservationsList(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"items": reservationItems(c.User.ID)})
}

// reservationAddInput Add 接口入参。新字段用 any 区分「没传」与传了零值：
// 没传保留旧值（旧客户端/旧数据兼容），传了才覆盖。
type reservationAddInput struct {
	ID           string
	Source       string
	Title        string
	Cover        string
	SeasonIndex  any
	AlbumID      any
	EpisodeLabel any
	AvailableAt  any
	// 370 预约客户端本地化：预计上线信息由客户端本地链路取得后同步存储，
	// 后端只存不巡检。schedulePublishTime 为秒级时间戳，scheduleCheckedAt
	// 为客户端上次本地检测时间（原样存储、只取较大值，不做单位换算）。
	SchedulePublishTime any
	SubInfo             any
	SubscribeNum        any
	ScheduleCheckedAt   any
}

// reservationBuildItem 合并存量预约与本次入参。availableAt 只接受正值覆盖，
// 客户端传 0/不传都不能把已记录的上线时间抹掉；notifiedAt 恒保留旧值，
// 提醒确认只能走 ack。370 新字段同理：schedulePublishTime/subscribeNum
// 传正值才更新、传 0/不传保留旧值，subInfo 传非空才更新、传空保留旧值，
// scheduleCheckedAt 取新旧较大值（多端同步不回退）。
func reservationBuildItem(prev map[string]any, in reservationAddInput) map[string]any {
	addedAt := toInt64(prev["addedAt"])
	if addedAt == 0 {
		addedAt = nowMs()
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = asString(prev["title"])
	}
	cover := strings.TrimSpace(in.Cover)
	if cover == "" {
		cover = asString(prev["cover"])
	}
	seasonIndex := toInt64(prev["seasonIndex"])
	if in.SeasonIndex != nil {
		seasonIndex = toInt64(in.SeasonIndex)
	}
	albumID := asString(prev["albumId"])
	if s := strings.TrimSpace(asString(in.AlbumID)); s != "" {
		albumID = s
	}
	episodeLabel := asString(prev["episodeLabel"])
	if s := strings.TrimSpace(asString(in.EpisodeLabel)); s != "" {
		episodeLabel = s
	}
	availableAt := toInt64(prev["availableAt"])
	if v := toInt64(in.AvailableAt); v > 0 {
		availableAt = v
	}
	schedulePublishTime := toInt64(prev["schedulePublishTime"])
	if v := toInt64(in.SchedulePublishTime); v > 0 {
		schedulePublishTime = v
	}
	subInfo := asString(prev["subInfo"])
	if v := strings.TrimSpace(asString(in.SubInfo)); v != "" {
		subInfo = v
	}
	subscribeNum := toInt64(prev["subscribeNum"])
	if v := toInt64(in.SubscribeNum); v > 0 {
		subscribeNum = v
	}
	scheduleCheckedAt := toInt64(prev["scheduleCheckedAt"])
	if v := toInt64(in.ScheduleCheckedAt); v > scheduleCheckedAt {
		scheduleCheckedAt = v
	}
	item := map[string]any{
		"id": in.ID, "source": in.Source, "title": title, "cover": cover,
		"seasonIndex": seasonIndex, "albumId": albumID, "episodeLabel": episodeLabel,
		"addedAt": addedAt, "availableAt": availableAt,
		"notifiedAt":          toInt64(prev["notifiedAt"]),
		"schedulePublishTime": schedulePublishTime, "subInfo": subInfo,
		"subscribeNum": subscribeNum, "scheduleCheckedAt": scheduleCheckedAt,
	}
	// 374 预约下载字段恒保留存量：客户端本地核对经 Add 回写时不许把
	// 后端监控的下载任务冲掉，增删只能走 /api/reservations/download。
	for _, k := range reservationDownloadKeys {
		if v, ok := prev[k]; ok {
			item[k] = v
		}
	}
	return item
}

var reservationDownloadKeys = []string{
	"downloadStatus", "downloadTarget", "downloadMergeAfter",
	"downloadDeleteAfterMerge", "downloadRequestedAt",
	"downloadDispatchedAt", "downloadTaskId", "downloadCommandId",
	"downloadError", "downloadEpisodeCount",
}

func handleReservationsAdd(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID                  string `json:"id"`
		Source              string `json:"source"`
		Title               string `json:"title"`
		Cover               string `json:"cover"`
		SeasonIndex         any    `json:"seasonIndex"`
		AlbumID             any    `json:"albumId"`
		EpisodeLabel        any    `json:"episodeLabel"`
		AvailableAt         any    `json:"availableAt"`
		SchedulePublishTime any    `json:"schedulePublishTime"`
		SubInfo             any    `json:"subInfo"`
		SubscribeNum        any    `json:"subscribeNum"`
		ScheduleCheckedAt   any    `json:"scheduleCheckedAt"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	id := strings.TrimSpace(body.ID)
	if id == "" {
		jsonErr(c, 400, "缺少剧集 id")
		return
	}
	source := body.Source
	if source == "" {
		source = "hongguo"
	}
	uid := c.User.ID
	key := reservationKey(source, id)
	var item map[string]any
	_ = reservStore.update(func(all *map[string]any) error {
		bucket := asMap((*all)[uid])
		if bucket == nil {
			bucket = map[string]any{}
			(*all)[uid] = bucket
		}
		item = reservationBuildItem(asMap(bucket[key]), reservationAddInput{
			ID: id, Source: source, Title: body.Title, Cover: body.Cover,
			SeasonIndex: body.SeasonIndex, AlbumID: body.AlbumID,
			EpisodeLabel: body.EpisodeLabel, AvailableAt: body.AvailableAt,
			SchedulePublishTime: body.SchedulePublishTime, SubInfo: body.SubInfo,
			SubscribeNum: body.SubscribeNum, ScheduleCheckedAt: body.ScheduleCheckedAt,
		})
		bucket[key] = item
		return nil
	})
	// 375 本地检测联动：客户端回写 availableAt>0 即已上线通知，
	// 立即触发预约下载下发（幂等，见 reservationNotifyAvailable）。
	if toInt64(item["availableAt"]) > 0 {
		go reservationNotifyAvailable(uid, source, id)
	}
	jsonOK(c, map[string]any{"ok": true, "item": item, "items": reservationItems(uid)})
}

// reservationNotifyAvailable 375 任一设备本地检测到已上线后通知后端：
// 写 availableAt 并立即尝试下发预约下载。下发成功后 downloadStatus
// 变 dispatched，每小时扫描只扫 pending，该剧的定时检测即被取消；
// 多设备重复通知幂等（tryDispatch 持锁且只处理 pending，不重复下发）。
// 下发暂时失败（取不到集数等）保持 pending，每小时扫描作重试兜底。
func reservationNotifyAvailable(uid, source, id string) bool {
	key := reservationKey(source, id)
	_ = reservStore.update(func(all *map[string]any) error {
		if m := asMap(asMap((*all)[uid])[key]); m != nil &&
			toInt64(m["availableAt"]) == 0 && toInt64(m["notifiedAt"]) == 0 {
			m["availableAt"] = nowMs()
		}
		return nil
	})
	return tryDispatchReservationDownload(uid, key, true)
}

func handleReservationAvailable(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID     string `json:"id"`
		Source string `json:"source"`
	}
	if c.bodyJSON(&body) != nil || strings.TrimSpace(body.ID) == "" {
		jsonErr(c, 400, "缺少剧集 id")
		return
	}
	source := body.Source
	if source == "" {
		source = "hongguo"
	}
	dispatched := reservationNotifyAvailable(c.User.ID, source, strings.TrimSpace(body.ID))
	jsonOK(c, map[string]any{"ok": true, "dispatched": dispatched,
		"items": reservationItems(c.User.ID)})
}

func handleReservationsDelete(c *Ctx) {
	if !auth(c) {
		return
	}
	id := strings.TrimSpace(c.query("id"))
	source := c.query("source")
	if source == "" {
		source = "hongguo"
	}
	uid := c.User.ID
	// 374 已上线点进详情会从预约去除：若还挂着待执行的预约下载，
	// 删除前先尝试下发，别把用户约好的下载一起删掉。
	tryDispatchReservationDownload(uid, reservationKey(source, id), true)
	_ = reservStore.update(func(all *map[string]any) error {
		if bucket := asMap((*all)[uid]); bucket != nil {
			delete(bucket, reservationKey(source, id))
		}
		return nil
	})
	jsonOK(c, map[string]any{"ok": true, "items": reservationItems(uid)})
}

// ---------- 预约上线状态：确认制提醒（370 起检测在客户端本地） ----------
//
// 状态机：availableAt=0 未上线；客户端本地检测命中后经 Add 传正值
// availableAt 写回同步（不写 notifiedAt）；check 只返回存量中全部
// availableAt>0 且 notifiedAt=0 的已上线项，不再扫上游、不依赖后端检测，
// 客户端展示提醒后调 ack 写 notifiedAt，确认前每次 check 都重复返回，
// 不会因客户端没展示成功（杀进程/切后台）把提醒吞掉。
// 下面的按 id 探测/标题兜底函数 370 起后端不再调用（巡检已停、check 不扫
// 上游），保留逻辑备查/复用；搜索去重在 content.go，不受影响。

type reservationHit struct {
	ID    string // 可播 id，标题兜底命中时可能与原预约 id 不同
	Cover string
}

func reservationCacheStore(key string, v reservationCheck) {
	resCheckMu.Lock()
	defer resCheckMu.Unlock()
	if _, ok := reservationCheckCache[key]; !ok {
		reservationCheckOrder = append(reservationCheckOrder, key)
	}
	reservationCheckCache[key] = v
	for len(reservationCheckCache) > 400 && len(reservationCheckOrder) > 0 {
		oldest := reservationCheckOrder[0]
		reservationCheckOrder = reservationCheckOrder[1:]
		delete(reservationCheckCache, oldest)
	}
}

// reservationProbeByID 按 id 查可播分集：seriesInfo→albumInfo，和详情页同源
// （UGC 合集在 video_detail 里是空壳，只查分集会永远判未上线）。
// 两路都报错才算检测失败（上游故障）；一路正常回空就是未上线，不算失败。
func reservationProbeByID(id string) (bool, error) {
	eps, _, epErr := episodeVids(id)
	if epErr == nil && len(eps) > 0 {
		return true, nil
	}
	alb, albErr := albumInfo(id)
	if albErr == nil && len(alb.Vids) > 0 {
		return true, nil
	}
	if epErr != nil && albErr != nil {
		return false, fmt.Errorf("分集查询失败(%v)；合集查询失败(%v)", epErr, albErr)
	}
	return false, nil
}

// reservationTitleHit 标题兜底：预约 id 上线后可能换新 id、旧 id 永远查不到分集，
// 按标题搜索找同剧同季的可播项（归一全名相等优先，其次季名基底+季号相等），
// 可播口径 !upcoming 且 episodeCount>0。
func reservationTitleHit(title string) *reservationHit {
	title = strings.TrimSpace(title)
	if title == "" {
		return nil
	}
	var seasonHit *reservationHit
	for _, it := range cgCardSlice(cgSearchCached(title)["items"]) {
		if cgBool(it["upcoming"]) || toInt64(it["episodeCount"]) <= 0 {
			continue
		}
		id := asString(it["id"])
		if id == "" {
			continue
		}
		candTitle := asString(it["title"])
		if cgLoose(candTitle) == cgLoose(title) {
			return &reservationHit{ID: id, Cover: asString(it["cover"])}
		}
		if seasonHit == nil && cgTitleMatch(title, candTitle) {
			seasonHit = &reservationHit{ID: id, Cover: asString(it["cover"])}
		}
	}
	return seasonHit
}

// reservationDetect 检测一部预约剧是否已上线，带 10 分钟缓存（命中/未命中都缓存，
// 检测失败不缓存、下次重试）。先按 id 查分集，不到再标题兜底搜索。
// 返回 (nil, nil)=未上线，(nil, err)=检测失败，(hit, nil)=已上线。
func reservationDetect(source, id, title string) (*reservationHit, error) {
	key := reservationKey(source, id)
	resCheckMu.Lock()
	if hit, ok := reservationCheckCache[key]; ok && nowMs()-hit.At < reservationTTLMS {
		resCheckMu.Unlock()
		if !hit.Available {
			return nil, nil
		}
		newID := hit.NewID
		if newID == "" {
			newID = id
		}
		return &reservationHit{ID: newID, Cover: hit.Cover}, nil
	}
	resCheckMu.Unlock()

	available, probeErr := reservationProbeByID(id)
	if available {
		reservationCacheStore(key, reservationCheck{At: nowMs(), Available: true})
		return &reservationHit{ID: id}, nil
	}
	if hit := reservationTitleHit(title); hit != nil {
		reservationCacheStore(key, reservationCheck{
			At: nowMs(), Available: true, NewID: hit.ID, Cover: hit.Cover,
		})
		return hit, nil
	}
	if probeErr != nil {
		return nil, probeErr
	}
	reservationCacheStore(key, reservationCheck{At: nowMs(), Available: false})
	return nil, nil
}

// reservationNowAvailable 判断一部剧当前是否有可播分集（不走标题兜底）。
func reservationNowAvailable(source, id string) bool {
	hit, _ := reservationDetect(source, id, "")
	return hit != nil
}

// reservationMergeInto 把 src 预约合并进 dst（id 迁移撞上已有预约时用）：
// 空字段补齐，时间取较早的非零值。
func reservationMergeInto(dst, src map[string]any) {
	for _, k := range []string{"title", "cover", "albumId", "episodeLabel", "subInfo"} {
		if asString(dst[k]) == "" && asString(src[k]) != "" {
			dst[k] = src[k]
		}
	}
	if toInt64(dst["seasonIndex"]) == 0 && toInt64(src["seasonIndex"]) != 0 {
		dst["seasonIndex"] = src["seasonIndex"]
	}
	for _, k := range []string{"addedAt", "availableAt", "notifiedAt"} {
		if a, b := toInt64(dst[k]), toInt64(src[k]); b != 0 && (a == 0 || b < a) {
			dst[k] = b
		}
	}
	for _, k := range []string{"schedulePublishTime", "subscribeNum"} {
		if toInt64(dst[k]) == 0 && toInt64(src[k]) != 0 {
			dst[k] = src[k]
		}
	}
	if toInt64(src["scheduleCheckedAt"]) > toInt64(dst["scheduleCheckedAt"]) {
		dst["scheduleCheckedAt"] = src["scheduleCheckedAt"]
	}
	// 374 预约下载：dst 没有就整组带过来，都有则保留先约的（pending 优先）
	if asString(dst["downloadStatus"]) == "" && asString(src["downloadStatus"]) != "" {
		for _, k := range reservationDownloadKeys {
			if v, ok := src[k]; ok {
				dst[k] = v
			}
		}
	}
}

// reservationApplyHit 在 bucket 内把检测命中写回：availableAt 只写一次、
// 不碰 notifiedAt；命中 id 与原 id 不同则迁移 id 并同步换 bucket key、补 cover。
// 迁移撞上已有同 id 预约则合并成一条。返回最终 key，原 key 已不存在
// （并发迁移/已删除）返回 ""。
func reservationApplyHit(bucket map[string]any, key string, hit *reservationHit, now int64) string {
	m := asMap(bucket[key])
	if m == nil || hit == nil {
		return ""
	}
	source := asString(m["source"])
	if source == "" {
		source = "hongguo"
	}
	if hit.Cover != "" && asString(m["cover"]) == "" {
		m["cover"] = hit.Cover
	}
	if toInt64(m["availableAt"]) == 0 {
		m["availableAt"] = now
	}
	if hit.ID == "" || hit.ID == asString(m["id"]) {
		return key
	}
	newKey := reservationKey(source, hit.ID)
	if existing := asMap(bucket[newKey]); existing != nil {
		reservationMergeInto(existing, m)
		delete(bucket, key)
		return newKey
	}
	delete(bucket, key)
	m["id"] = hit.ID
	bucket[newKey] = m
	return newKey
}

func reservationPublicItem(m map[string]any) map[string]any {
	source := asString(m["source"])
	if source == "" {
		source = "hongguo"
	}
	return map[string]any{
		"id": asString(m["id"]), "source": source,
		"title": asString(m["title"]), "cover": asString(m["cover"]),
		"seasonIndex": toInt64(m["seasonIndex"]), "albumId": asString(m["albumId"]),
		"episodeLabel": asString(m["episodeLabel"]),
		"addedAt":      toInt64(m["addedAt"]), "availableAt": toInt64(m["availableAt"]),
		"schedulePublishTime":      toInt64(m["schedulePublishTime"]),
		"subInfo":                  asString(m["subInfo"]),
		"subscribeNum":             toInt64(m["subscribeNum"]),
		"scheduleCheckedAt":        toInt64(m["scheduleCheckedAt"]),
		"downloadStatus":           asString(m["downloadStatus"]),
		"downloadTarget":           m["downloadTarget"],
		"downloadMergeAfter":       m["downloadMergeAfter"],
		"downloadDeleteAfterMerge": m["downloadDeleteAfterMerge"],
		"downloadError":            asString(m["downloadError"]),
	}
}

// reservationAvailableItems 只读存量：返回全部已上线未确认项
// （availableAt>0 且 notifiedAt=0，确认前重复返回）。370 起后端不扫上游、
// 不做上线检测——availableAt 由客户端本地检测后经 Add 同步写回，或为
// 369 及以前后端检测留下的存量。旧数据 notifiedAt>0 而 availableAt=0 是
// 旧版已提醒过的，不返回。
func reservationAvailableItems(uid string) []any {
	available := []any{}
	reservStore.view(func(all *map[string]any) {
		for _, v := range asMap((*all)[uid]) {
			m := asMap(v)
			if m == nil || toInt64(m["availableAt"]) == 0 || toInt64(m["notifiedAt"]) != 0 {
				continue
			}
			available = append(available, reservationPublicItem(m))
		}
	})
	sort.Slice(available, func(i, j int) bool {
		ai, aj := asMap(available[i]), asMap(available[j])
		if toInt64(ai["availableAt"]) != toInt64(aj["availableAt"]) {
			return toInt64(ai["availableAt"]) < toInt64(aj["availableAt"])
		}
		return toInt64(ai["addedAt"]) > toInt64(aj["addedAt"])
	})
	return available
}

// handleReservationsCheck 兼容保留：只回存量已上线未确认项，不触发后端
// 检测。客户端本地检测命中后先经 Add 更新 availableAt/新字段，再靠本接口
// （或列表）拿提醒、展示后 ack。无本地签名链的 WebUI 也走这条存量提醒。
func handleReservationsCheck(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"available": reservationAvailableItems(c.User.ID)})
}

// reservationAck 把确认过的已上线项写 notifiedAt（只写第一次，重复 ack 不刷新）。
// 返回本次新确认条数。
func reservationAck(uid string, acks []struct{ ID, Source string }) int {
	now := nowMs()
	acked := 0
	_ = reservStore.update(func(all *map[string]any) error {
		bucket := asMap((*all)[uid])
		for _, a := range acks {
			source := a.Source
			if source == "" {
				source = "hongguo"
			}
			m := asMap(bucket[reservationKey(source, a.ID)])
			if m == nil {
				// 兜底按 id 字段扫：key 与 id 不一致的历史数据也能确认
				for _, v := range bucket {
					if mm := asMap(v); mm != nil && asString(mm["id"]) == a.ID {
						m = mm
						break
					}
				}
			}
			if m != nil && toInt64(m["notifiedAt"]) == 0 {
				m["notifiedAt"] = now
				acked++
			}
		}
		return nil
	})
	return acked
}

// handleReservationsAck 提醒确认：body {items:[{id,source}]} 或 {id,source}。
func handleReservationsAck(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID     string `json:"id"`
		Source string `json:"source"`
		Items  []struct {
			ID     string `json:"id"`
			Source string `json:"source"`
		} `json:"items"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	var acks []struct{ ID, Source string }
	for _, it := range body.Items {
		if id := strings.TrimSpace(it.ID); id != "" {
			acks = append(acks, struct{ ID, Source string }{id, it.Source})
		}
	}
	if id := strings.TrimSpace(body.ID); id != "" {
		acks = append(acks, struct{ ID, Source string }{id, body.Source})
	}
	if len(acks) == 0 {
		jsonErr(c, 400, "缺少剧集 id")
		return
	}
	acked := reservationAck(c.User.ID, acks)
	jsonOK(c, map[string]any{"ok": true, "acked": acked, "items": reservationItems(c.User.ID)})
}

func handleLoginPoster(c *Ctx) {
	n := c.Params["n"]
	if len(n) != 1 || n[0] < '0' || n[0] > '6' {
		http.NotFound(c.W, c.R)
		return
	}
	p := filepath.Join(serverDir(), "login-poster-"+n+".jpg")
	if _, err := os.Stat(p); err != nil {
		http.NotFound(c.W, c.R)
		return
	}
	c.W.Header().Set("Cache-Control", "public, max-age=604800")
	http.ServeFile(c.W, c.R, p)
}

// ---------- 374 预约下载：后端每小时监控上线后自动下载全集 ----------
//
// Gy 明确要求：预约详情点下载=预约下载全集（不选集），后端每小时扫
// 一次待执行的预约下载任务，查预计上线时间/可播分集，上线后自动下：
// 目标 NAS 走现有后端下载任务，目标设备下发 download 指令进指令队列
// （设备离线也先入队，上线/打开/轮询时拉取执行），远程服务器走现有
// storage dispatch。提醒仍是客户端本地检测+确认制，本监控只管下载，
// 不恢复 369 的后端提醒巡检。
// 目标口径：NAS/电脑(Windows桌面)/手机/Linux/其他设备/远程服务器；
// 电视剔除（TV/老 TV 不作下载目标，pickDownloadDevice 已挡）；
// 合并勾选远程服务器与 iOS 不给（服务端强制清掉），安卓手机/Pad、
// Windows、Linux、NAS 有合并。

var reservationDownloadMu sync.Mutex

// normalizeReservationDownloadTarget 校验并规范化预约下载目标，
// 返回落盘的目标 map 与合并选择（按目标能力强制修正）。
func normalizeReservationDownloadTarget(uid string, target map[string]any,
	mergeAfter, deleteAfterMerge bool) (map[string]any, bool, bool, error) {
	kind := asString(target["kind"])
	if kind == "" {
		kind = "nas"
	}
	if !mergeAfter {
		deleteAfterMerge = false
	}
	switch kind {
	case "nas":
		return map[string]any{"kind": "nas", "name": "NAS 后端"}, mergeAfter, deleteAfterMerge, nil
	case "device":
		deviceID := strings.TrimSpace(asString(target["deviceId"]))
		if deviceID == "" {
			return nil, false, false, fmt.Errorf("缺少目标设备")
		}
		dev, err := pickDownloadDevice(uid, deviceID)
		if err != nil {
			return nil, false, false, err
		}
		if dev.Platform == "ios" {
			mergeAfter, deleteAfterMerge = false, false
		}
		return map[string]any{"kind": "device", "deviceId": deviceID,
			"name": dev.Name, "platform": dev.Platform}, mergeAfter, deleteAfterMerge, nil
	case "storage":
		storageID := strings.TrimSpace(asString(target["storageId"]))
		localID := strings.TrimSpace(asString(target["storageLocalId"]))
		rec, _ := findStorage(storageID, uid)
		if rec == nil && localID != "" {
			// 手机/iOS 本地远程服务器 id 与后端 storage id 不同
			// （心跳同步时生成 d_<device>_<local>），按 aux.localId 反查。
			ensureStorageAux()
			storageAuxStore.view(func(m *map[string]*storageAux) {
				for id, a := range *m {
					if a != nil && a.LocalID == localID {
						if r, _ := findStorage(id, uid); r != nil {
							rec = r
						}
					}
				}
			})
		}
		if rec == nil {
			return nil, false, false, fmt.Errorf("远程服务器不存在或还没同步到后端，请保持 App 在线稍后再试")
		}
		// 远程服务器不给合并勾选（内部合并后上传）
		return map[string]any{"kind": "storage", "storageId": rec.ID,
			"name": rec.Name}, false, false, nil
	default:
		return nil, false, false, fmt.Errorf("不支持的下载目标")
	}
}

// reservationPendingDownloadTasks 375 我的下载合成卡片：待上线（pending）
// 与下发失败（failed）的预约下载也进下载任务列表，显「预约下载 ·
// 等待上线」+预计时间+目标设备；上线下发后 downloadStatus 变 dispatched，
// 合成卡片消失、真实下载任务卡片接替，不重复。
func reservationPendingDownloadTasks(uid string) []map[string]any {
	if uid == "" {
		return nil
	}
	out := []map[string]any{}
	for _, raw := range reservationItems(uid) {
		item := asMap(raw)
		st := asString(item["downloadStatus"])
		if st != "pending" && st != "failed" {
			continue
		}
		target := asMap(item["downloadTarget"])
		targetName := asString(target["name"])
		if targetName == "" {
			targetName = "目标设备"
		}
		sched := asString(item["subInfo"])
		if sched == "" {
			if ts := toInt64(item["schedulePublishTime"]); ts > 0 {
				sched = "预计" + time.UnixMilli(ts).Format("1月2日 15:04") + "上线"
			} else {
				sched = "预计上线时间待公布"
			}
		}
		detail := "预约下载 · 等待上线 · " + sched + " · 下载到 " + targetName
		status := "reservation_pending"
		if st == "failed" {
			status = "reservation_failed"
			detail = "预约下载失败 · " + sched + " · 下载到 " + targetName
		}
		out = append(out, map[string]any{
			"id":       "reservation:" + asString(item["source"]) + ":" + asString(item["id"]),
			"seriesId": asString(item["id"]), "title": asString(item["title"]),
			"cover": asString(item["cover"]), "source": asString(item["source"]),
			"status": status, "percent": 0, "doneCount": 0, "totalCount": 0,
			"detail": detail, "error": asString(item["downloadError"]),
			"createdAt":          toInt64(item["downloadRequestedAt"]),
			"reservationPending": true, "schedulePublishTime": toInt64(item["schedulePublishTime"]),
			"subInfo": asString(item["subInfo"]), "downloadTargetName": targetName,
			"downloadTarget": target,
		})
	}
	return out
}

// handleReservationDownload 预约下载全集：写入/更新预约条目的下载任务，
// 同时确保该剧在预约列表里（没预约过也一并预约）。已上线则立即尝试
// 下发，不等下一轮小时扫描。
func handleReservationDownload(c *Ctx) {
	if !auth(c) {
		return
	}
	var body map[string]any
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	id := strings.TrimSpace(asString(body["id"]))
	if id == "" {
		id = strings.TrimSpace(asString(body["seriesId"]))
	}
	if id == "" {
		jsonErr(c, 400, "缺少剧集 id")
		return
	}
	source := asString(body["source"])
	if source == "" {
		source = "hongguo"
	}
	uid := c.User.ID
	mergeAfter, _ := body["mergeAfterDownload"].(bool)
	deleteAfterMerge, _ := body["deleteEpisodesAfterMerge"].(bool)
	target, mergeAfter, deleteAfterMerge, err := normalizeReservationDownloadTarget(
		uid, asMap(body["target"]), mergeAfter, deleteAfterMerge)
	if err != nil {
		jsonErr(c, 400, err.Error())
		return
	}
	key := reservationKey(source, id)
	var item map[string]any
	_ = reservStore.update(func(all *map[string]any) error {
		bucket := asMap((*all)[uid])
		if bucket == nil {
			bucket = map[string]any{}
			(*all)[uid] = bucket
		}
		item = reservationBuildItem(asMap(bucket[key]), reservationAddInput{
			ID: id, Source: source,
			Title: asString(body["title"]), Cover: asString(body["cover"]),
			SeasonIndex: body["seasonIndex"], AlbumID: body["albumId"],
			EpisodeLabel:        body["episodeLabel"],
			SchedulePublishTime: body["schedulePublishTime"],
			SubInfo:             body["subInfo"], SubscribeNum: body["subscribeNum"],
		})
		item["downloadStatus"] = "pending"
		item["downloadTarget"] = target
		item["downloadMergeAfter"] = mergeAfter
		item["downloadDeleteAfterMerge"] = deleteAfterMerge
		item["downloadRequestedAt"] = nowMs()
		item["downloadDispatchedAt"] = int64(0)
		item["downloadTaskId"] = ""
		item["downloadCommandId"] = ""
		item["downloadError"] = ""
		bucket[key] = item
		return nil
	})
	targetName := asString(target["name"])
	if targetName == "" {
		targetName = "目标设备"
	}
	// 若其实已经上线（竞态/旧详情），立即下发不等整点扫描
	go tryDispatchReservationDownload(uid, key, false)
	jsonOK(c, map[string]any{"ok": true, "item": item,
		"items":   reservationItems(uid),
		"message": "已预约下载全集，上线后自动下载到 " + targetName})
}

// handleReservationDownloadCancel 取消待执行的预约下载（已下发的不能撤）。
func handleReservationDownloadCancel(c *Ctx) {
	if !auth(c) {
		return
	}
	id := strings.TrimSpace(c.query("id"))
	source := c.query("source")
	if source == "" {
		source = "hongguo"
	}
	uid := c.User.ID
	cancelled := false
	_ = reservStore.update(func(all *map[string]any) error {
		if m := asMap(asMap((*all)[uid])[reservationKey(source, id)]); m != nil &&
			asString(m["downloadStatus"]) == "pending" {
			for _, k := range reservationDownloadKeys {
				delete(m, k)
			}
			cancelled = true
		}
		return nil
	})
	jsonOK(c, map[string]any{"ok": true, "cancelled": cancelled,
		"items": reservationItems(uid)})
}

var reEpisodeCountLabel = regexp.MustCompile(`(\d+)\s*集`)

// reservationEpisodeCount 上线后取全集集数：分集列表优先，合集其次，
// 都拿不到时解析 episodeLabel（如「全80集」）兜底。
func reservationEpisodeCount(id, label string) int {
	if eps, _, err := episodeVids(id); err == nil && len(eps) > 0 {
		return len(eps)
	}
	if alb, err := albumInfo(id); err == nil && len(alb.Vids) > 0 {
		return len(alb.Vids)
	}
	if m := reEpisodeCountLabel.FindStringSubmatch(label); m != nil {
		n := 0
		fmt.Sscanf(m[1], "%d", &n)
		if n > 0 && n <= 500 {
			return n
		}
	}
	return 0
}

// migrateBookmarkID 上线换新 id 时同步迁移收藏里的旧 id，
// 否则我的收藏点进去永远是未上线旧详情（374 预约收藏）。
func migrateBookmarkID(uid, source, oldID, newID, cover string) {
	if oldID == "" || newID == "" || oldID == newID || libraryStore == nil {
		return
	}
	_ = libraryStore.update(func(all *map[string]any) error {
		row := asMap(asMap((*all)[uid])[source])
		payload := asMap(row["payload"])
		bookmarks := asMap(payload["bookmarks"])
		entry := asMap(bookmarks[oldID])
		if entry == nil {
			return nil
		}
		if asMap(bookmarks[newID]) == nil {
			entry["id"] = newID
			if cover != "" && asString(entry["cover"]) == "" {
				entry["cover"] = cover
			}
			bookmarks[newID] = entry
		}
		delete(bookmarks, oldID)
		row["updatedAt"] = nowMs()
		return nil
	})
}

// tryDispatchReservationDownload 尝试下发一条待执行的预约下载。
// force=true 时不看预计上线时间（删除预约前/已确认上线时用）。
// 返回是否已下发。未上线/未到预计时间返回 false 保持 pending，
// 下一轮小时扫描再试；目标失效置 failed 不再重试。
func tryDispatchReservationDownload(uid, key string, force bool) bool {
	reservationDownloadMu.Lock()
	defer reservationDownloadMu.Unlock()
	var item map[string]any
	reservStore.view(func(all *map[string]any) {
		if m := asMap(asMap((*all)[uid])[key]); m != nil {
			item = map[string]any{}
			for k, v := range m {
				item[k] = v
			}
		}
	})
	if item == nil || asString(item["downloadStatus"]) != "pending" {
		return false
	}
	source := asString(item["source"])
	if source == "" {
		source = "hongguo"
	}
	id := asString(item["id"])
	title := asString(item["title"])
	now := nowMs()
	availableAt := toInt64(item["availableAt"])
	if availableAt == 0 && !force {
		// 377 节奏：未到点不查；到点立即查，未上线5分钟重试一次，
		// 仍未上线恢复3天一查（等新排期由客户端核对同步）。
		sched := toInt64(item["schedulePublishTime"]) * 1000
		checked := toInt64(item["scheduleCheckedAt"])
		const day3 = int64(3 * 24 * 3600 * 1000)
		if sched > now {
			return false
		}
		if sched > 0 && checked >= sched+5*60*1000 && now-checked < day3 {
			return false
		}
		if sched == 0 && checked > 0 && now-checked < day3 {
			return false
		}
		_ = reservStore.update(func(all *map[string]any) error {
			if m := asMap(asMap((*all)[uid])[key]); m != nil {
				m["scheduleCheckedAt"] = now
			}
			return nil
		})
	}
	hitID := id
	if availableAt == 0 {
		hit, err := reservationDetect(source, id, title)
		if err != nil {
			log.Printf("[reservation-download] %s 上线检测失败，下轮重试: %v", title, err)
			return false
		}
		if hit == nil {
			return false // 还没上线，保持 pending
		}
		hitID = hit.ID
		// 写回上线状态；换新 id 时迁移预约 key 与收藏 id
		var finalKey string
		_ = reservStore.update(func(all *map[string]any) error {
			bucket := asMap((*all)[uid])
			finalKey = reservationApplyHit(bucket, key, hit, now)
			return nil
		})
		if finalKey == "" {
			return false
		}
		if hitID != id {
			migrateBookmarkID(uid, source, id, hitID, hit.Cover)
		}
		key = finalKey
		id = hitID
	}
	count := reservationEpisodeCount(id, asString(item["episodeLabel"]))
	if count <= 0 {
		log.Printf("[reservation-download] %s 已上线但取不到全集集数，下轮重试", title)
		_ = reservStore.update(func(all *map[string]any) error {
			if m := asMap(asMap((*all)[uid])[key]); m != nil {
				m["downloadError"] = "已上线但取不到全集集数，下一轮自动重试"
			}
			return nil
		})
		return false
	}
	eps := make([]any, count)
	for i := range eps {
		eps[i] = i + 1
	}
	target := asMap(item["downloadTarget"])
	mergeAfter, _ := item["downloadMergeAfter"].(bool)
	deleteAfterMerge, _ := item["downloadDeleteAfterMerge"].(bool)
	isAdmin := false
	usersStore.view(func(m *map[string]*userRecord) {
		if u := (*m)[uid]; u != nil && u.Role == "admin" {
			isAdmin = true
		}
	})
	actor := &actorInfo{Owner: uid, UserID: uid, IsAdmin: isAdmin}
	result, err := dispatchDownload(actor, map[string]any{
		"source": source, "title": title, "seriesId": id,
		"cover": asString(item["cover"]), "episodes": eps,
		"target": target, "mergeAfterDownload": mergeAfter,
		"deleteEpisodesAfterMerge": deleteAfterMerge,
	})
	if err != nil {
		log.Printf("[reservation-download] %s 下发失败: %v", title, err)
		_ = reservStore.update(func(all *map[string]any) error {
			if m := asMap(asMap((*all)[uid])[key]); m != nil &&
				asString(m["downloadStatus"]) == "pending" {
				m["downloadStatus"] = "failed"
				m["downloadError"] = err.Error()
			}
			return nil
		})
		return false
	}
	_ = reservStore.update(func(all *map[string]any) error {
		if m := asMap(asMap((*all)[uid])[key]); m != nil {
			m["downloadStatus"] = "dispatched"
			m["downloadDispatchedAt"] = nowMs()
			m["downloadEpisodeCount"] = count
			m["downloadError"] = ""
			m["downloadCommandId"] = asString(result["commandId"])
			if task := asMap(result["task"]); task != nil {
				m["downloadTaskId"] = asString(task["id"])
			}
			if toInt64(m["availableAt"]) == 0 {
				m["availableAt"] = nowMs()
			}
		}
		return nil
	})
	log.Printf("[reservation-download] %s 已上线，预约下载全集 %d 集已下发（%s）",
		title, count, asString(result["mode"]))
	return true
}

// scanReservationDownloads 扫全部账号待执行的预约下载（每小时一轮）。
func scanReservationDownloads() {
	type job struct{ uid, key string }
	var jobs []job
	reservStore.view(func(all *map[string]any) {
		for uid, raw := range *all {
			for key, v := range asMap(raw) {
				if m := asMap(v); m != nil &&
					asString(m["downloadStatus"]) == "pending" {
					jobs = append(jobs, job{uid, key})
				}
			}
		}
	})
	for _, j := range jobs {
		tryDispatchReservationDownload(j.uid, j.key, false)
	}
}

// startReservationDownloadMonitor 374 后端每小时监控预约下载上线。
// 启动后先扫一轮（补重启期间上线的），之后每小时一轮。
// 只扫预约下载任务，不做提醒巡检（提醒仍客户端本地）。
func startReservationDownloadMonitor() {
	go func() {
		time.Sleep(30 * time.Second)
		scanReservationDownloads()
		tick := time.NewTicker(5 * time.Minute) // 377 到点立即/5分钟重试，平时3天一查（门控在 tryDispatch）
		defer tick.Stop()
		for range tick.C {
			scanReservationDownloads()
		}
	}()
}
