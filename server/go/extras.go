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
}

// reservationBuildItem 合并存量预约与本次入参。availableAt 只接受正值覆盖，
// 客户端传 0/不传都不能把后端已检测到的上线时间抹掉；notifiedAt 恒保留旧值，
// 提醒确认只能走 ack。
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
	return map[string]any{
		"id": in.ID, "source": in.Source, "title": title, "cover": cover,
		"seasonIndex": seasonIndex, "albumId": albumID, "episodeLabel": episodeLabel,
		"addedAt": addedAt, "availableAt": availableAt,
		"notifiedAt": toInt64(prev["notifiedAt"]),
	}
}

func handleReservationsAdd(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID           string `json:"id"`
		Source       string `json:"source"`
		Title        string `json:"title"`
		Cover        string `json:"cover"`
		SeasonIndex  any    `json:"seasonIndex"`
		AlbumID      any    `json:"albumId"`
		EpisodeLabel any    `json:"episodeLabel"`
		AvailableAt  any    `json:"availableAt"`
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
		})
		bucket[key] = item
		return nil
	})
	jsonOK(c, map[string]any{"ok": true, "item": item, "items": reservationItems(uid)})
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
	_ = reservStore.update(func(all *map[string]any) error {
		if bucket := asMap((*all)[uid]); bucket != nil {
			delete(bucket, reservationKey(source, id))
		}
		return nil
	})
	jsonOK(c, map[string]any{"ok": true, "items": reservationItems(uid)})
}

// ---------- 预约上线检测：确认制提醒 + 标题兜底 + 定时巡检 ----------
//
// 状态机：availableAt=0 未上线；检测命中只写 availableAt（不写 notifiedAt）；
// check 返回全部 availableAt>0 且 notifiedAt=0 的已上线项，客户端展示提醒后
// 调 ack 写 notifiedAt，确认前每次 check 都重复返回，不会因客户端没展示成功
// （杀进程/切后台）把提醒吞掉。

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
	for _, k := range []string{"title", "cover", "albumId", "episodeLabel"} {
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
	}
}

// reservationScanUser 扫一个用户的未上线预约（availableAt=0 且未确认过提醒），
// 命中写 availableAt 并落盘；返回全部已上线未确认项（确认前重复返回）。
// 旧数据 notifiedAt>0 而 availableAt=0 是旧版已提醒过的，不再检测、不再返回。
// 检测失败逐条打日志与「未上线」区分，巡检汇总也单独计数。
func reservationScanUser(uid string) (available []any, newHits, failures int) {
	type pendingItem struct{ key, id, source, title string }
	var pending []pendingItem
	reservStore.view(func(all *map[string]any) {
		for key, v := range asMap((*all)[uid]) {
			m := asMap(v)
			if m == nil || toInt64(m["availableAt"]) != 0 || toInt64(m["notifiedAt"]) != 0 {
				continue
			}
			if id := asString(m["id"]); id != "" {
				pending = append(pending, pendingItem{
					key: key, id: id,
					source: asString(m["source"]), title: asString(m["title"]),
				})
			}
		}
	})
	type hitItem struct {
		key string
		hit *reservationHit
	}
	var hits []hitItem
	// 串行跑，预约数量通常个位数；并发会把上游打挂（原版同理）
	for _, item := range pending {
		hit, err := reservationDetect(item.source, item.id, item.title)
		if err != nil {
			failures++
			log.Printf("[reservations] 上线检测失败 uid=%s source=%s id=%s title=%q: %v",
				uid, item.source, item.id, item.title, err)
			continue
		}
		if hit != nil {
			hits = append(hits, hitItem{item.key, hit})
		}
	}
	if len(hits) > 0 {
		now := nowMs()
		_ = reservStore.update(func(all *map[string]any) error {
			bucket := asMap((*all)[uid])
			for _, h := range hits {
				if reservationApplyHit(bucket, h.key, h.hit, now) != "" {
					newHits++
				}
			}
			return nil
		})
	}
	available = []any{}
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
	return available, newHits, failures
}

func handleReservationsCheck(c *Ctx) {
	if !auth(c) {
		return
	}
	available, _, _ := reservationScanUser(c.User.ID)
	jsonOK(c, map[string]any{"available": available})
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

// ---------- 后端定时巡检 ----------

const (
	reservationPatrolDelay    = 3 * time.Minute // 启动后先延迟，避免与启动抢资源
	reservationPatrolInterval = time.Hour
)

var reservationPatrolMu sync.Mutex

// startReservationPatrol main() 启动：延迟几分钟首扫，之后每小时扫一轮。
func startReservationPatrol() {
	go func() {
		time.Sleep(reservationPatrolDelay)
		reservationPatrolOnce()
		ticker := time.NewTicker(reservationPatrolInterval)
		defer ticker.Stop()
		for range ticker.C {
			reservationPatrolOnce()
		}
	}()
}

// reservationPatrolOnce 扫全部用户未上线预约，复用 check 的同一检测逻辑，
// 命中只写 availableAt，等客户端下次 check 时提醒并 ack。防重入：
// 上一轮没跑完本轮直接跳过。
func reservationPatrolOnce() {
	if !reservationPatrolMu.TryLock() {
		log.Printf("[reservations] 巡检上一轮未结束，本轮跳过")
		return
	}
	defer reservationPatrolMu.Unlock()
	var uids []string
	pendingCount := 0
	reservStore.view(func(all *map[string]any) {
		for uid, v := range *all {
			has := false
			for _, item := range asMap(v) {
				m := asMap(item)
				if m != nil && toInt64(m["availableAt"]) == 0 &&
					toInt64(m["notifiedAt"]) == 0 && asString(m["id"]) != "" {
					has = true
					pendingCount++
				}
			}
			if has {
				uids = append(uids, uid)
			}
		}
	})
	if len(uids) == 0 {
		return
	}
	sort.Strings(uids)
	totalHits, totalFailures := 0, 0
	for _, uid := range uids {
		_, hits, failures := reservationScanUser(uid)
		totalHits += hits
		totalFailures += failures
	}
	log.Printf("[reservations] 巡检完成 users=%d pending=%d newAvailable=%d failures=%d",
		len(uids), pendingCount, totalHits, totalFailures)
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
