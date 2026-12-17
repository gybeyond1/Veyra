package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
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
}

func registerExtrasRoutes(r *router) {
	r.GET("/api/library", handleLibraryGet)
	r.PUT("/api/library", handleLibraryPut)
	r.GET("/api/reservations", handleReservationsList)
	r.POST("/api/reservations", handleReservationsAdd)
	r.DELETE("/api/reservations", handleReservationsDelete)
	r.POST("/api/reservations/check", handleReservationsCheck)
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

func handleReservationsAdd(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID     string `json:"id"`
		Source string `json:"source"`
		Title  string `json:"title"`
		Cover  string `json:"cover"`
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
		prev := asMap(bucket[key])
		addedAt := toInt64(prev["addedAt"])
		if addedAt == 0 {
			addedAt = nowMs()
		}
		notifiedAt := toInt64(prev["notifiedAt"])
		title := strings.TrimSpace(body.Title)
		if title == "" {
			title = asString(prev["title"])
		}
		cover := strings.TrimSpace(body.Cover)
		if cover == "" {
			cover = asString(prev["cover"])
		}
		item = map[string]any{
			"id": id, "source": source, "title": title, "cover": cover,
			"addedAt": addedAt, "notifiedAt": notifiedAt,
		}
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

// reservationNowAvailable 判断一部剧当前是否有可播分集，带 10 分钟缓存。
func reservationNowAvailable(source, id string) bool {
	key := reservationKey(source, id)
	resCheckMu.Lock()
	hit, ok := reservationCheckCache[key]
	if ok && nowMs()-hit.At < reservationTTLMS {
		resCheckMu.Unlock()
		return hit.Available
	}
	resCheckMu.Unlock()

	// 公开源走 seriesInfo→albumInfo，和详情页同源：UGC 合集在 video_detail 里是空壳，
	// 只查分集会永远判未上线。
	available := false
	if eps, _, err := episodeVids(id); err == nil && len(eps) > 0 {
		available = true
	}
	if !available {
		if alb, err := albumInfo(id); err == nil && len(alb.Vids) > 0 {
			available = true
		}
	}
	resCheckMu.Lock()
	if _, ok := reservationCheckCache[key]; !ok {
		reservationCheckOrder = append(reservationCheckOrder, key)
	}
	reservationCheckCache[key] = reservationCheck{At: nowMs(), Available: available}
	for len(reservationCheckCache) > 400 && len(reservationCheckOrder) > 0 {
		oldest := reservationCheckOrder[0]
		reservationCheckOrder = reservationCheckOrder[1:]
		delete(reservationCheckCache, oldest)
	}
	resCheckMu.Unlock()
	return available
}

func handleReservationsCheck(c *Ctx) {
	if !auth(c) {
		return
	}
	uid := c.User.ID
	all := reservStore.get()
	bucket := asMap(all[uid])
	available := []any{}
	changed := false
	for _, v := range bucket {
		m := asMap(v)
		if toInt64(m["notifiedAt"]) != 0 {
			continue
		}
		id := asString(m["id"])
		source := asString(m["source"])
		if id == "" {
			continue
		}
		if reservationNowAvailable(source, id) {
			m["notifiedAt"] = nowMs()
			available = append(available, map[string]any{
				"id": id, "source": source, "title": asString(m["title"]), "cover": asString(m["cover"]),
			})
			changed = true
		}
	}
	if changed {
		_ = reservStore.flushLocked()
	}
	jsonOK(c, map[string]any{"available": available})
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
