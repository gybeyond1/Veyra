package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// 红果 V5 接口编排：详情分集 / 播放取址 / 评论 / 弹幕 / 演员 / 相关作品。
// 签名调用 sign.go 的 Sign / SignPlayback（已与 JS 对齐）。

const hgAPIHost = "https://api5-normal-sinfonlineb.fqnovel.com"

var (
	seriesEpCache = map[string]*epCache{}
	vidEpCache    = map[string]string{}
	epCacheMu     = &sync.Mutex{}
	epCacheTTL    = 10 * 60 * 1000
)

type epCache struct {
	At  int64
	Eps []epEntry
}

type epEntry struct {
	Index int    `json:"index"`
	ID    string `json:"id"`
}

// v5Device 返回指定用途的设备参数（版本号按接口用途切换）。
func v5Device(purpose string) map[string]string {
	d := map[string]string{
		"iid": "1905892595382586", "device_id": "1905892595378490", "ac": "wifi", "channel": "update_64",
		"aid": "8662", "app_name": "novelread", "device_platform": "android", "os": "android",
		"ssmix": "a", "device_type": "25053RT47C", "device_brand": "Redmi", "language": "zh",
		"os_api": "36", "os_version": "16", "resolution": "1280*2772", "dpi": "520",
		"host_abi": "arm64-v8a", "dragon_device_type": "phone", "compliance_status": "0",
		"need_personal_recommend": "1", "player_so_load": "1", "is_android_pad_screen": "0",
	}
	vc, vn := "71332", "7.1.3.32"
	switch purpose {
	case "detail":
		vc, vn = "72232", "7.2.2.32"
	case "play":
		vc, vn = "74532", "7.4.5.32"
	case "comment":
		vc, vn = "74332", "7.4.3.32"
	case "cast":
		vc, vn = "73532", "7.3.5.32"
	}
	for _, k := range []string{"version_code", "manifest_version_code", "update_version_code", "pv_player"} {
		d[k] = vc
	}
	d["version_name"] = vn
	return d
}

// signedPost 用 V5 签名发起 POST，返回解析后的 JSON。
func signedPost(base string, values map[string]string, body []byte, purpose string, layout int, extra map[string]string) (map[string]any, error) {
	var reqURL string
	var headers map[string]string
	nowMs := time.Now().UnixMilli()
	if layout > 0 {
		reqURL, headers = SignPlaybackWithMillis(base, values, body, nowMs, layout)
	} else {
		reqURL, headers = SignWithMillis(base, values, body, nowMs)
	}
	for k, v := range extra {
		headers[k] = v
	}
	fr, err := curlFetch(reqURL, fetchOptions{
		Method: "POST", Headers: headers, Body: body, Proxy: cfg.BackendProxy,
		Timeout: 20 * time.Second, MaxBytes: 8 << 20,
	})
	if err != nil {
		return nil, err
	}
	var root map[string]any
	if err := json.Unmarshal(fr.Body, &root); err != nil {
		return nil, fmt.Errorf("响应非 JSON: %s", truncate(string(fr.Body), 120))
	}
	return root, nil
}

func signedGet(base string, values map[string]string, body []byte, purpose string, layout int, extra map[string]string) (map[string]any, error) {
	var reqURL string
	var headers map[string]string
	nowMs := time.Now().UnixMilli()
	if layout > 0 {
		reqURL, headers = SignPlaybackWithMillis(base, values, body, nowMs, layout)
	} else {
		reqURL, headers = SignWithMillis(base, values, body, nowMs)
	}
	for k, v := range extra {
		headers[k] = v
	}
	fr, err := curlFetch(reqURL, fetchOptions{Headers: headers, Proxy: cfg.BackendProxy, Timeout: 20 * time.Second, MaxBytes: 8 << 20})
	if err != nil {
		return nil, err
	}
	var root map[string]any
	if err := json.Unmarshal(fr.Body, &root); err != nil {
		return nil, fmt.Errorf("响应非 JSON: %s", truncate(string(fr.Body), 120))
	}
	return root, nil
}

func truncate(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) > n {
		return s[:n]
	}
	return s
}

// ---------- 分集列表 ----------
func episodeVids(seriesID string) ([]epEntry, map[string]any, error) {
	epCacheMu.Lock()
	hit := seriesEpCache[seriesID]
	epCacheMu.Unlock()
	if hit != nil && nowMs()-hit.At < int64(epCacheTTL) {
		return hit.Eps, map[string]any{}, nil
	}
	values := v5Device("detail")
	body := []byte(`{"series_id":"` + seriesID + `"}`)
	root, err := signedPost(hgAPIHost+"/novel/player/video_detail/v1/", values, body, "detail", 0,
		map[string]string{"User-Agent": "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"})
	if err != nil {
		return nil, nil, err
	}
	data := asMap(root["data"])
	vd := asMap(data["video_data"])
	var eps []epEntry
	for _, item := range asSlice(vd["video_list"]) {
		m := asMap(item)
		id := asString(m["vid"])
		if id == "" {
			continue
		}
		eps = append(eps, epEntry{Index: len(eps) + 1, ID: id})
	}
	meta := map[string]any{"title": asString(vd["series_title"]), "cover": asString(vd["series_cover"]), "episodeCnt": toInt(vd["episode_cnt"])}
	if len(eps) > 0 {
		epCacheMu.Lock()
		seriesEpCache[seriesID] = &epCache{At: nowMs(), Eps: eps}
		epCacheMu.Unlock()
	}
	return eps, meta, nil
}

// ---------- 详情 ----------
func handleDetail(c *Ctx) {
	id := strings.TrimSpace(c.query("id"))
	if id == "" {
		jsonErr(c, 400, "缺少 id")
		return
	}
	// 先抓网页（不签名）
	var raw map[string]any
	text, _, err := curlText("https://hongguoduanju.com/detail?series_id="+url.QueryEscape(id), fetchOptions{Timeout: 10 * time.Second})
	if err == nil {
		if rd := extractRouterData(text); rd != nil {
			raw = asMap(rd["loaderData"])
		}
	}
	var vids []string
	eps := asSlice(asMap(raw["detail_page"])["episode_list"])
	if len(eps) == 0 {
		eps = asSlice(raw["episode_list"])
	}
	for _, e := range eps {
		m := asMap(e)
		v := asString(m["vid"])
		if v == "" {
			v = asString(m["id"])
		}
		if v != "" {
			vids = append(vids, v)
		}
	}
	// 新版页面把可播分集放在 detail_page.seriesDetail.vid_list（字符串数组，不是对象数组）
	sd := asMap(asMap(raw["detail_page"])["seriesDetail"])
	for _, e := range asSlice(sd["vid_list"]) {
		if v := asString(e); v != "" {
			vids = append(vids, v)
		}
	}
	album := false
	if len(vids) == 0 {
		epEntries, meta, e := episodeVids(id)
		if e == nil {
			for _, x := range epEntries {
				vids = append(vids, x.ID)
			}
			if raw == nil || asMap(raw["detail_page"]) == nil {
				raw = map[string]any{"detail_page": map[string]any{"seriesDetail": map[string]any{
					"series_id": id, "series_name": meta["title"], "series_cover": meta["cover"], "series_intro": "",
				}}}
			}
		}
	}
	if len(vids) == 0 && asMap(raw["detail_page"]) == nil {
		jsonErr(c, 404, "没有这个剧集")
		return
	}
	jsonOK(c, map[string]any{"raw": raw, "vids": vids, "album": album})
}

// extractRouterData 从 HTML 里提取 _ROUTER_DATA = {...}（大括号配平，处理字符串转义）。
func extractRouterData(html string) map[string]any {
	markers := []string{"_ROUTER_DATA = ", "_ROUTER_DATA=", "window._ROUTER_DATA = "}
	start := -1
	for _, m := range markers {
		if i := strings.Index(html, m); i >= 0 {
			start = i + len(m)
			break
		}
	}
	if start < 0 || start >= len(html) {
		return nil
	}
	return extractJSONObject(html, start)
}

func extractJSONObject(s string, start int) map[string]any {
	i := start
	for i < len(s) && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t') {
		i++
	}
	if i >= len(s) || s[i] != '{' {
		return nil
	}
	depth, inStr, esc := 0, false, false
	end := -1
	for j := i; j < len(s); j++ {
		ch := s[j]
		if inStr {
			if esc {
				esc = false
				continue
			}
			if ch == '\\' {
				esc = true
				continue
			}
			if ch == '"' {
				inStr = false
			}
			continue
		}
		if ch == '"' {
			inStr = true
			continue
		}
		if ch == '{' {
			depth++
		}
		if ch == '}' {
			depth--
			if depth == 0 {
				end = j + 1
				break
			}
		}
	}
	if end < 0 {
		return nil
	}
	dec := json.NewDecoder(strings.NewReader(s[i:end]))
	dec.UseNumber()
	var root map[string]any
	if dec.Decode(&root) != nil {
		return nil
	}
	if m, ok := normalizeNumbers(root).(map[string]any); ok {
		return m
	}
	return root
}

// normalizeNumbers 递归把 json.Number 转字符串（19 位 ID 保精度），小整数保留。
func normalizeNumbers(v any) any {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			x[k] = normalizeNumbers(val)
		}
		return x
	case []any:
		for i, val := range x {
			x[i] = normalizeNumbers(val)
		}
		return x
	case json.Number:
		s := string(x)
		// 长整数（>=16 位）转字符串保精度；普通数字转 float64 让前端当数值
		digits := strings.TrimPrefix(s, "-")
		if len(digits) >= 16 && !strings.ContainsAny(s, ".eE") {
			return s
		}
		if n, err := x.Int64(); err == nil {
			return n
		}
		if f, err := x.Float64(); err == nil {
			return f
		}
		return s
	}
	return v
}

// ---------- 评论 ----------
func redbookComments(groupID, seriesID string, payload map[string]any, source, channel int) (map[string]any, error) {
	values := v5Device("comment")
	bodyBytes, _ := json.Marshal(payload)
	base := hgAPIHost + "/novel/commentapi/comment/list/" + url.PathEscape(groupID) + "/v1/"
	extra := map[string]string{
		"User-Agent": "com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)",
		"Accept":     "application/json", "Content-Type": "application/json; charset=utf-8",
		"Comment-Source": fmt.Sprintf("%d", source), "Server-Channel": fmt.Sprintf("%d", channel),
	}
	reqURL, headers := SignPlaybackWithMillis(base, values, bodyBytes, time.Now().UnixMilli(), LayoutVeyra)
	for k, v := range extra {
		headers[k] = v
	}
	fr, err := curlFetch(reqURL, fetchOptions{
		Method: "POST", Headers: headers, Body: bodyBytes, Proxy: cfg.BackendProxy,
		Timeout: 20 * time.Second, MaxBytes: 8 << 20,
	})
	if err != nil {
		return nil, err
	}
	var root map[string]any
	if err := json.Unmarshal(fr.Body, &root); err != nil {
		return nil, fmt.Errorf("评论返回格式错误")
	}
	return root, nil
}

func handleComments(c *Ctx) {
	series := strings.TrimSpace(c.query("series"))
	episode := strings.TrimSpace(c.query("episode"))
	cursor := strings.TrimSpace(c.query("cursor"))
	if series == "" || episode == "" {
		jsonErr(c, 400, "缺少 series / episode")
		return
	}
	payload := map[string]any{
		"comment_source": 4, "server_channel": 18, "group_id": episode, "group_type": 30,
		"comment_type": 4, "sort": 1, "need_count": true, "count": 20, "cursor": cursor,
		"aid": 8662, "compliance_status": 0,
		"business_param": map[string]any{"book_id": series, "req_type": 0},
	}
	root, err := redbookComments(episode, series, payload, 4, 18)
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	if toInt(root["code"]) != 0 {
		jsonErr(c, 502, "评论接口返回 "+toString(root["code"]))
		return
	}
	data := asMap(root["data"])
	info := asMap(data["common_list_info"])
	items := []map[string]any{}
	for _, w := range asSlice(data["data_list"]) {
		cm := asMap(asMap(w)["comment"])
		if cm == nil {
			continue
		}
		common := asMap(cm["common"])
		if toInt(common["status"]) != 1 {
			continue
		}
		content := asString(asMap(common["content"])["text"])
		if content == "" {
			continue
		}
		id := asString(cm["comment_id"])
		if id == "" {
			continue
		}
		base := asMap(asMap(common["user_info"])["base_info"])
		avatar := asString(base["user_avatar"])
		if !strings.HasPrefix(avatar, "https:") {
			avatar = ""
		}
		stats := asMap(cm["statistics"])
		likes := toInt(stats["digg_count"])
		if _, ok := stats["digg_count"]; !ok {
			likes = toInt(stats["like_count"])
		}
		if _, ok := stats["digg_count"]; !ok {
			likes = toInt(common["digg_count"])
		}
		cc := content
		if len(cc) > 2000 {
			cc = cc[:2000]
		}
		created := toInt64(common["create_timestamp"])
		items = append(items, map[string]any{
			"id": id, "author": asString(base["user_name"]), "avatar": avatar,
			"content": cc, "created": created, "likes": likes,
		})
	}
	next := asString(info["cursor"])
	more := asBool(info["has_more"]) && next != "" && next != cursor
	if !more {
		next = ""
	}
	total := toInt(info["total"])
	if total == 0 {
		total = len(items)
	}
	jsonOK(c, map[string]any{"items": items, "nextCursor": next, "hasMore": more, "total": total})
}

func asBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case string:
		return x == "true" || x == "1"
	}
	return false
}

// ---------- 弹幕 ----------
func handleDanmaku(c *Ctx) {
	series := strings.TrimSpace(c.query("series"))
	episode := strings.TrimSpace(c.query("episode"))
	start := toInt(c.query("start"))
	if start < 0 {
		start = 0
	}
	duration := toInt(c.query("duration"))
	if duration <= start {
		duration = start + 60000
	}
	if series == "" || episode == "" {
		jsonErr(c, 400, "缺少 series / episode")
		return
	}
	payload := map[string]any{
		"comment_source": 601, "server_channel": 1000, "group_id": episode, "group_type": 30,
		"comment_type": 20, "sort": 1, "count": 90, "cursor": "", "aid": 8662, "compliance_status": 0,
		"business_param": map[string]any{
			"book_id": series, "start_offset_time": start, "playlet_item_duration": duration,
			"need_danmaku_guide_type": []int{1, 3, 4, 2},
		},
	}
	root, err := redbookComments(episode, series, payload, 601, 1000)
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	if toInt(root["code"]) != 0 {
		jsonErr(c, 502, "弹幕接口返回 "+toString(root["code"]))
		return
	}
	data := asMap(root["data"])
	items := []map[string]any{}
	seen := map[string]bool{}
	for _, w := range asSlice(data["data_list"]) {
		cm := asMap(asMap(w)["comment"])
		if cm == nil {
			continue
		}
		common := asMap(cm["common"])
		expand := asMap(cm["expand"])
		t := toInt64(expand["offset_time"])
		if t < int64(start) || t >= int64(duration) {
			continue
		}
		text := strings.Map(func(r rune) rune {
			if r < 32 && r != '\t' {
				return -1
			}
			return r
		}, asString(asMap(common["content"])["text"]))
		if text == "" {
			continue
		}
		id := asString(cm["comment_id"])
		if seen[id] {
			continue
		}
		seen[id] = true
		items = append(items, map[string]any{"id": id, "text": text, "timeMS": t})
		if len(items) >= 90 {
			break
		}
	}
	extra := asMap(data["extra"])
	nextMS := toInt64(extra["next_query_danmaku_list_time"])
	jsonOK(c, map[string]any{"items": items, "nextMS": nextMS, "durationMS": int64(duration)})
}

// ---------- 演员表 ----------
func handleCast(c *Ctx) {
	id := strings.TrimSpace(c.query("id"))
	if !regexp.MustCompile(`^\d+$`).MatchString(id) {
		jsonOK(c, map[string]any{"contentType": 0, "actors": []any{}})
		return
	}
	result, err := getCast(id)
	if err != nil {
		jsonOK(c, map[string]any{"contentType": 0, "actors": []any{}})
		return
	}
	jsonOK(c, result)
}

func getCast(seriesID string) (map[string]any, error) {
	values := v5Device("cast")
	body := []byte(`{"series_id":"` + seriesID + `"}`)
	root, err := signedPost(hgAPIHost+"/novel/player/video_detail/v1/", values, body, "cast", 0,
		map[string]string{"User-Agent": "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"})
	if err != nil {
		return nil, err
	}
	vd := asMap(asMap(root["data"])["video_data"])
	contentType := toInt(vd["content_type"])
	actors := []map[string]any{}
	for _, cel := range asSlice(vd["celebrities"]) {
		m := asMap(cel)
		name := asString(m["nickname"])
		if name == "" {
			name = asString(m["name"])
		}
		role := strings.TrimPrefix(asString(m["sub_title"]), "饰 ")
		if role == "" {
			role = asString(m["role_name"])
		}
		avatar := strings.Replace(asString(m["avatar"]), "http://", "https://", 1)
		uid, encID := uidFromSchema(asString(m["schema"])), asString(m["encrypted_celebrity_id"])
		actors = append(actors, map[string]any{
			"name": name, "role": role, "avatar": normalizeCover(avatar),
			"uid": uid, "encId": encID, "intro": asString(m["intro"]), "duty": "",
		})
	}
	// celebrity/list 补出品方（真人剧只补出品方组）
	q := v5Device("cast")
	q["series_id"] = seriesID
	q["list_type"] = "3"
	q["offset"] = "0"
	q["count"] = "50"
	reqURL, headers := SignWithMillis(hgAPIHost+"/reading/user/celebrity/list/v1/", q, nil, time.Now().UnixMilli())
	fr, err := curlFetch(reqURL, fetchOptions{Headers: headers, Proxy: cfg.BackendProxy, Timeout: 15 * time.Second})
	if err == nil {
		var lr map[string]any
		if json.Unmarshal(fr.Body, &lr) == nil {
			for _, group := range asSlice(asMap(lr["data"])["main_creator_user_list"]) {
				gm := asMap(group)
				duty := asString(gm["group_type"])
				if contentType != 0 && duty != "出品方" {
					continue
				}
				for _, u := range asSlice(gm["ugc_user_infos"]) {
					base := asMap(asMap(u)["base_info"])
					name := asString(base["name"])
					if name == "" {
						name = asString(base["nickname"])
					}
					if name == "" {
						continue
					}
					uid := asString(base["user_id"])
					if uid == "" {
						uid = asString(base["uid"])
					}
					actors = append(actors, map[string]any{
						"name": name, "role": "", "avatar": normalizeCover(asString(base["avatar_thumb"]) + asString(base["avatar"])),
						"uid": uid, "encId": "", "intro": asString(base["description"]), "duty": duty,
					})
				}
			}
		}
	}
	dutyRank := map[string]int{"出品方": 0, "主演": 1, "配角": 2}
	// 稳定排序：按 duty 排名，未知的排最后
	for i := 0; i < len(actors); i++ {
		for j := i + 1; j < len(actors); j++ {
			ri, oki := dutyRank[asString(actors[i]["duty"])]
			rj, okj := dutyRank[asString(actors[j]["duty"])]
			if !oki {
				ri = 99
			}
			if !okj {
				rj = 99
			}
			if rj < ri {
				actors[i], actors[j] = actors[j], actors[i]
			}
		}
	}
	// 去重（按 uid/name）
	seen := map[string]bool{}
	uniq := []map[string]any{}
	for _, a := range actors {
		key := asString(a["uid"])
		if key == "" {
			key = asString(a["name"])
		}
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		uniq = append(uniq, a)
	}
	return map[string]any{"contentType": contentType, "actors": uniq}, nil
}

func uidFromSchema(schema string) string {
	u, err := url.Parse(schema)
	if err != nil {
		return ""
	}
	return u.Query().Get("uid")
}

func normalizeCover(cover string) string {
	if cover == "" {
		return ""
	}
	// 签名 HEIC 封面换 byteimg JPEG 模板
	re := regexp.MustCompile(`(p\d+-)reading-sign\.fqnovelpic\.com(/[^?]*?)\.heic`)
	if m := re.FindStringSubmatch(cover); m != nil {
		return "https://" + m[1] + "novel.byteimg.com" + m[2] + "~tplv-shrink:640:0.image"
	}
	return cover
}

// ---------- 参演作品 ----------
func handleCastWorks(c *Ctx) {
	uid := strings.TrimSpace(c.query("uid"))
	encID := strings.TrimSpace(c.query("encId"))
	if uid == "" && encID == "" {
		jsonOK(c, map[string]any{"works": []any{}})
		return
	}
	works := getActorWorks(uid, encID)
	jsonOK(c, map[string]any{"works": works})
}

func getActorWorks(uid, encID string) []map[string]any {
	works := []map[string]any{}
	if uid != "" {
		values := v5Device("cast")
		reqURL, headers := SignWithMillis(hgAPIHost+"/novel/commentapi/user/profile/"+url.PathEscape(uid)+"/v1/", values, nil, time.Now().UnixMilli())
		fr, err := curlFetch(reqURL, fetchOptions{Headers: headers, Proxy: cfg.BackendProxy, Timeout: 15 * time.Second})
		if err == nil {
			var root map[string]any
			if json.Unmarshal(fr.Body, &root) == nil {
				for _, w := range asSlice(root["data_list"]) {
					video := asMap(asMap(w)["video"])
					if video == nil {
						continue
					}
					common := asMap(video["common"])
					title := asString(common["title"])
					sid := asString(video["video_id"])
					if title == "" || sid == "" {
						continue
					}
					var subs []string
					for _, s := range asSlice(asMap(video["expand"])["sub_title_list"]) {
						if t := asString(asMap(s)["text"]); t != "" {
							subs = append(subs, t)
						}
					}
					works = append(works, map[string]any{
						"title": title, "seriesId": sid, "cover": normalizeCover(asString(common["cover"])),
						"subTitle": strings.Join(subs, "·"), "playCnt": toInt(asMap(video["stat"])["play_cnt"]),
					})
				}
			}
		}
	}
	if encID != "" {
		q := v5Device("cast")
		q["encrypted_celebrity_ids"] = encID
		q["offset"] = "0"
		q["count"] = "20"
		q["req_scene"] = "0"
		reqURL, headers := SignWithMillis(hgAPIHost+"/reading/user/celebrity/works/v1/", q, nil, time.Now().UnixMilli())
		fr, err := curlFetch(reqURL, fetchOptions{Headers: headers, Proxy: cfg.BackendProxy, Timeout: 15 * time.Second})
		if err == nil {
			var root map[string]any
			if json.Unmarshal(fr.Body, &root) == nil {
				for _, wk := range asSlice(asMap(root["data"])["works"]) {
					for _, v := range asSlice(asMap(wk)["video_list"]) {
						vm := asMap(v)
						title := asString(vm["title"])
						sid := asString(vm["series_id"])
						if title == "" {
							continue
						}
						works = append(works, map[string]any{
							"title": title, "seriesId": sid, "cover": normalizeCover(asString(vm["cover"])),
							"copyright": asString(vm["copyright"]), "subTitle": asString(vm["sub_title"]),
							"playCnt": toInt(vm["play_cnt"]),
						})
					}
				}
			}
		}
	}
	return works
}

// ---------- 相关作品 ----------
func handleRelated(c *Ctx) {
	sid := strings.TrimSpace(c.query("id"))
	if sid == "" {
		jsonOK(c, []any{})
		return
	}
	jsonOK(c, relatedWorks(sid))
}

func relatedWorks(sid string) []map[string]any {
	values := v5Device("detail")
	values["book_id"] = sid
	values["from"] = "detail_page_more_related"
	values["scene"] = "10"
	values["new_search_middle_page"] = "false"
	values["bookstore_tab_type"] = "0"
	values["query_history_removed"] = "false"
	values["user_is_login"] = "0"
	values["bookstore_tab"] = "0"
	values["search_middle_page_version"] = "0"
	values["pad_column_detail"] = "0"
	values["hot_word_exchange"] = "false"
	values["device_level"] = "3"
	values["limit"] = "0"
	values["offset"] = "0"
	values["is_horizontal_screen"] = "false"
	values["reader_single_col_from_ip_strategy"] = "false"
	reqURL, headers := SignWithMillis(hgAPIHost+"/reading/bookapi/plan/v:version/", values, nil, time.Now().UnixMilli())
	fr, err := curlFetch(reqURL, fetchOptions{Headers: headers, Proxy: cfg.BackendProxy, Timeout: 15 * time.Second})
	items := []map[string]any{}
	if err != nil {
		return items
	}
	var root map[string]any
	if json.Unmarshal(fr.Body, &root) != nil {
		return items
	}
	data := asMap(root["data"])
	var cells []any
	for _, cell := range asSlice(data["cells"]) {
		cm := asMap(cell)
		if toInt(cm["show_type"]) == 547 || strings.Contains(asString(cm["cell_name"]), "相关") || strings.Contains(asString(cm["cell_name"]), "更多推荐") {
			cells = append(cells, cm["video_data"])
		}
	}
	for _, vd := range cells {
		for _, v := range asSlice(vd) {
			vm := asMap(v)
			id := asString(vm["series_id"])
			if id == "" {
				id = asString(vm["id"])
			}
			title := asString(vm["series_title"])
			if title == "" {
				title = asString(vm["title"])
			}
			if id == "" || title == "" {
				continue
			}
			items = append(items, map[string]any{
				"id": id, "title": title, "cover": normalizeCover(asString(vm["series_cover"])),
				"episodeLabel": asString(vm["episode_right_text"]), "score": asString(vm["score"]),
			})
		}
	}
	return items
}

// ---------- 取流 ----------
func fetchFromHGFetch(episodeID string, album bool) (map[string]any, error) {
	u := fmt.Sprintf("%s/play?episode=%s&album=%d", strings.TrimRight(cfg.HGFetchURL, "/"), url.QueryEscape(episodeID), boolInt(album))
	fr, err := curlFetch(u, fetchOptions{Timeout: 30 * time.Second, MaxBytes: 1 << 20})
	if err != nil {
		return nil, err
	}
	var root map[string]any
	if json.Unmarshal(fr.Body, &root) != nil {
		return nil, fmt.Errorf("取流返回格式错误: %s", truncate(string(fr.Body), 100))
	}
	if msg := asString(root["error"]); msg != "" {
		return nil, fmt.Errorf("%s", msg)
	}
	return root, nil
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func episodesFromHGFetch(seriesID string) []epEntry {
	u := fmt.Sprintf("%s/episodes?series=%s", strings.TrimRight(cfg.HGFetchURL, "/"), url.QueryEscape(seriesID))
	fr, err := curlFetch(u, fetchOptions{Timeout: 20 * time.Second, MaxBytes: 4 << 20})
	if err != nil {
		return nil
	}
	var root map[string]any
	if json.Unmarshal(fr.Body, &root) != nil {
		return nil
	}
	var eps []epEntry
	for _, e := range asSlice(root["episodes"]) {
		em := asMap(e)
		id := asString(em["id"])
		if id == "" {
			continue
		}
		eps = append(eps, epEntry{Index: toInt(em["index"]), ID: id})
	}
	return eps
}

func resolveEpisodeID(vid, series, episode, title string) string {
	v := strings.TrimSpace(vid)
	if regexp.MustCompile(`^\d{4,25}$`).MatchString(v) {
		return v
	}
	epCacheMu.Lock()
	if cached := vidEpCache[v]; v != "" && cached != "" {
		epCacheMu.Unlock()
		return cached
	}
	epCacheMu.Unlock()

	var eps []epEntry
	sid := strings.TrimSpace(series)
	if sid != "" {
		eps = episodesFromHGFetch(sid)
	}
	if len(eps) == 0 {
		eps, _, _ = episodeVids(sid)
	}
	if (len(eps) == 0) && title != "" {
		if alt := resolveSeriesByTitle(title, toInt(episode)); alt != "" && alt != sid {
			sid = alt
			eps = episodesFromHGFetch(sid)
		}
	}
	n := toInt(episode)
	for _, e := range eps {
		if e.Index == n && n > 0 {
			return e.ID
		}
	}
	return ""
}

func resolveSeriesByTitle(title string, episodes int) string {
	u := "https://hongguoduanju.com/search/" + url.PathEscape(title)
	text, _, err := curlText(u, fetchOptions{Timeout: 10 * time.Second})
	if err != nil {
		return ""
	}
	rd := extractRouterData(text)
	if rd == nil {
		return ""
	}
	var best string
	norm := func(s string) string {
		return strings.ToLower(regexp.MustCompile(`[\s\p{P}]+`).ReplaceAllString(s, ""))
	}
	target := norm(title)
	var walk func(any)
	walk = func(v any) {
		switch x := v.(type) {
		case map[string]any:
			t := norm(asString(x["series_title"]) + asString(x["title"]))
			sid := asString(x["series_id"])
			if sid == "" {
				sid = asString(x["id"])
			}
			if sid != "" && t != "" {
				cnt := toInt(x["episode_cnt"])
				if cnt == 0 {
					cnt = len(asSlice(x["episodeVids"]))
				}
				if t == target && (episodes == 0 || cnt >= episodes) {
					best = sid
				}
			}
			for _, val := range x {
				walk(val)
			}
		case []any:
			for _, val := range x {
				walk(val)
			}
		}
	}
	walk(rd)
	return best
}

func handlePlayDirect(c *Ctx) {
	vid := strings.TrimSpace(c.query("vid"))
	series := strings.TrimSpace(c.query("series_id"))
	if series == "" {
		series = strings.TrimSpace(c.query("series"))
	}
	episode := strings.TrimSpace(c.query("episode"))
	title := strings.TrimSpace(c.query("title"))
	album := c.query("album") == "1" || c.query("kind") == "album"
	if vid == "" && (series == "" || episode == "") {
		jsonErr(c, 400, "缺少 vid（或 series + episode）")
		return
	}
	epID := resolveEpisodeID(vid, series, episode, title)
	if epID == "" {
		jsonErr(c, 502, "这一集定位不到 episode_id")
		return
	}
	got, err := fetchFromHGFetch(epID, album)
	if err != nil && !album {
		got, err = fetchFromHGFetch(epID, true) // 合集语义兜底
	}
	if err != nil {
		jsonErr(c, 502, "直连取流失败: "+err.Error())
		return
	}
	mainURL := asString(got["url"])
	key := asString(got["key"])
	quality := asString(got["quality"])
	var alts []string
	for _, a := range asSlice(got["altUrls"]) {
		alts = append(alts, asString(a))
	}
	encrypt := any(nil)
	if key != "" {
		encrypt = map[string]any{"key": key, "spade_a": ""}
	}
	jsonOK(c, map[string]any{
		"vid": vid, "definition": quality, "main_url": mainURL,
		"backup_url": firstOr(alts, ""), "encrypt": encrypt, "duration": 0,
	})
}

func firstOr(a []string, def string) string {
	if len(a) > 0 {
		return a[0]
	}
	return def
}

func handleStream(c *Ctx) {
	vid := strings.TrimSpace(c.query("vid"))
	series := strings.TrimSpace(c.query("series"))
	episode := strings.TrimSpace(c.query("episode"))
	title := strings.TrimSpace(c.query("title"))
	album := c.query("album") == "1" || c.query("kind") == "album"
	if vid == "" && (series == "" || episode == "") {
		jsonErr(c, 400, "缺少 vid（或 series + episode）")
		return
	}
	keyPart := vid
	if keyPart == "" {
		keyPart = series + "-" + episode
	}
	re := regexp.MustCompile(`[^a-zA-Z0-9_-]`)
	streamDir := filepath.Join(os.TempDir(), "veyra-stream")
	_ = os.MkdirAll(streamDir, 0o755)
	outFile := filepath.Join(streamDir, re.ReplaceAllString(keyPart, "")+".mp4")
	if st, err := os.Stat(outFile); err == nil && st.Size() > 100000 {
		http.ServeFile(c.W, c.R, outFile)
		return
	}
	epID := resolveEpisodeID(vid, series, episode, title)
	if epID == "" {
		jsonErr(c, 502, "定位剧集失败")
		return
	}
	got, err := fetchFromHGFetch(epID, album)
	if err != nil && !album {
		got, err = fetchFromHGFetch(epID, true)
	}
	if err != nil {
		jsonErr(c, 502, "播放取流失败: "+err.Error())
		return
	}
	mainURL, key := asString(got["url"]), asString(got["key"])
	args := []string{"-hide_banner", "-loglevel", "error", "-y"}
	if regexp.MustCompile(`(?i)^[0-9a-f]{32}$`).MatchString(key) {
		args = append(args, "-decryption_key", strings.ToLower(key))
	}
	args = append(args, "-i", mainURL, "-c", "copy", "-movflags", "+faststart", "-f", "mp4", outFile)
	cmd := exec.Command("ffmpeg", args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		jsonErr(c, 502, "转封装失败: "+truncate(stderr.String(), 200))
		return
	}
	if st, err := os.Stat(outFile); err != nil || st.Size() < 100000 {
		jsonErr(c, 502, "转封装无有效输出")
		return
	}
	http.ServeFile(c.W, c.R, outFile)
}

func handleRelayPlay(c *Ctx) {
	sid := strings.TrimSpace(c.query("series_id"))
	vid := strings.TrimSpace(c.query("vid"))
	if sid == "" || vid == "" {
		jsonErr(c, 400, "缺少 series_id 或 vid")
		return
	}
	ref := map[string]any{"content_type": 1004, "from_video_id": "", "series_id": sid, "vid": vid, "video_platform": 3}
	b, _ := json.Marshal(ref)
	target := "https://djapi.999888456.xyz/api/hongguo/play?id=" + url.QueryEscape(base64.StdEncoding.EncodeToString(b))
	fr, err := curlFetch(target, fetchOptions{
		Headers: map[string]string{"User-Agent": "Mozilla/5.0 (Linux; Android 16; 25053RT47C) AppleWebKit/537.36"},
		Proxy:   cfg.BackendProxy, Timeout: 15 * time.Second, MaxBytes: 512 << 10,
	})
	if err != nil {
		jsonErr(c, 502, "中转请求失败: "+err.Error())
		return
	}
	c.W.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = c.W.Write(fr.Body)
}

func registerHongguoRoutes(r *router) {
	r.GET("/api/web/hongguo/detail", handleDetail)
	r.GET("/api/web/hongguo/comments", handleComments)
	r.GET("/api/web/hongguo/danmaku", handleDanmaku)
	r.GET("/api/web/hongguo/cast", handleCast)
	r.GET("/api/web/hongguo/cast-works", handleCastWorks)
	r.GET("/api/web/hongguo/related", handleRelated)
	r.GET("/api/web/hongguo/stream", handleStream)
	r.GET("/api/hongguo/play-direct", handlePlayDirect)
	r.GET("/api/hongguo/relay-play", handleRelayPlay)
}

var _ = http.MethodGet
