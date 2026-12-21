package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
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

func v5Device(purpose string) map[string]string {
	d := v5DeviceRaw(purpose)
	hgIdentMu.Lock()
	if hgIdentID != "" {
		d["device_id"] = hgIdentID
		d["iid"] = hgIdentIID
	}
	hgIdentMu.Unlock()
	return d
}

// v5DeviceRaw 返回指定用途的设备参数（版本号按接口用途切换）。
func v5DeviceRaw(purpose string) map[string]string {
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

// hgParseJSONBytes 解析上游 JSON 并保住 19 位 ID 精度（对齐原版 parseJsonPreservingIds）：
// >=16 位整数转字符串，小整数保留数值。禁止对上游响应直接 json.Unmarshal（float64 丢精度）。
func hgParseJSONBytes(b []byte) (map[string]any, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var root map[string]any
	if err := dec.Decode(&root); err != nil {
		return nil, err
	}
	if m, ok := normalizeNumbers(root).(map[string]any); ok {
		return m, nil
	}
	return root, nil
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
	root, err := hgParseJSONBytes(fr.Body)
	if err != nil {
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
	root, err := hgParseJSONBytes(fr.Body)
	if err != nil {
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
	return episodeVidsRetry(seriesID, 3)
}
func episodeVidsFresh(seriesID string) ([]epEntry, map[string]any, error) {
	return episodeVidsRetry(seriesID, 0)
}
func episodeVidsRetry(seriesID string, retries int) ([]epEntry, map[string]any, error) {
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
	if len(eps) == 0 && retries > 0 && registerHgDevice() {
		return episodeVidsRetry(seriesID, retries-1)
	}
	meta := map[string]any{"title": asString(vd["series_title"]), "cover": asString(vd["series_cover"]), "episodeCnt": toInt(vd["episode_cnt"]), "label": asString(vd["episode_right_text"])}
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
	// 新版页面 seriesDetail.vid_list 只是前几集预览（实测恒 3 集，episode_cnt 才是总集数），
	// 不能当全集用：只留作 App 接口失败时的兜底，与 Node 版忽略 vid_list 的行为对齐。
	sd := asMap(asMap(raw["detail_page"])["seriesDetail"])
	var previewVids []string
	seen := map[string]bool{}
	for _, v := range vids {
		seen[v] = true
	}
	for _, e := range asSlice(sd["vid_list"]) {
		if v := asString(e); v != "" && !seen[v] {
			seen[v] = true
			previewVids = append(previewVids, v)
		}
	}
	album := false
	episodeCnt := toInt(sd["episode_cnt"])
	synthRaw := func(title, cover string) map[string]any {
		return map[string]any{"detail_page": map[string]any{"seriesDetail": map[string]any{
			"series_id": id, "series_name": title, "series_cover": cover, "series_intro": "",
		}}}
	}
	// 网页 episode_list 也可能只是 3 集预览且不带 episode_cnt：集数少/对不上总集数
	// 都必须问 App video_detail 拿全集，防 3 集回归。
	if len(vids) <= 3 || (episodeCnt > 0 && len(vids) < episodeCnt) {
		// 网页版只收录部分片源：用 App 详情接口兜底拿分集（原版 seriesInfo）。
		epEntries, meta, e := episodeVids(id)
		if e != nil {
			// 原版 seriesInfo 抛错时只记日志、不判 unavailable，下面按网页结果收尾。
			log.Printf("[detail] videoDetail 兜底失败: %v", e)
		} else {
			if len(epEntries) > len(vids) {
				vids = vids[:0]
				for _, x := range epEntries {
					vids = append(vids, x.ID)
				}
			}
			if asMap(raw["detail_page"]) == nil && asString(meta["title"]) != "" {
				raw = synthRaw(asString(meta["title"]), asString(meta["cover"]))
			}
			if len(vids) == 0 {
				/* video_detail 空壳多两种：还没上线的待播剧，和 UGC 合集（个人创作者的
				   多集视频）。后者的分集挂在 album_detail 下，再问一次就能拿到。 */
				if alb, ae := albumInfo(id); ae == nil && len(alb.Vids) > 0 {
					vids = alb.Vids
					album = true
					if alb.Title != "" {
						raw = synthRaw(alb.Title, alb.Cover)
					}
				} else if len(previewVids) == 0 {
					/* 剧在库里但一集都没有（待播 / 已下线）：别回 404，让客户端把详情页
					   打开、写一句「暂时没有可播放的剧集」。label 带 episode_right_text。 */
					if raw == nil {
						raw = map[string]any{}
					}
					jsonOK(c, map[string]any{"raw": raw, "vids": []string{}, "unavailable": true, "label": asString(meta["label"])})
					return
				}
			}
		}
	}
	if len(vids) == 0 {
		vids = previewVids
	}
	if len(vids) == 0 && asMap(raw["detail_page"]) == nil {
		jsonErr(c, 404, "没有这个剧集")
		return
	}
	if raw == nil {
		raw = map[string]any{}
	}
	if vids == nil {
		vids = []string{}
	}
	/* album=true 告诉客户端这批 vid 属于 UGC 合集，本地直连取流时要换 PUGC 分组。 */
	jsonOK(c, map[string]any{"raw": raw, "vids": vids, "album": album})
	if len(vids) > 0 {
		go mapVidsToEpisodes(id, append([]string(nil), vids...))
	}
}

// albumInfoResult UGC 合集详情（原版 hongguo-app.js albumInfo 同形状）。
type albumInfoResult struct {
	Vids       []string
	Title      string
	Cover      string
	Label      string
	EpisodeCnt int
}

// albumInfo 问 album_detail 拿 UGC 合集分集：album_id 就是搜索结果给的 series_id。
func albumInfo(albumID string) (albumInfoResult, error) {
	body, _ := json.Marshal(map[string]any{
		"album_id": albumID, "need_video_detail_info": true,
		"series_ids": []string{}, "biz_param": map[string]any{"video_platform": 3},
	})
	// 原版 hgApp 设备版本 73532，与 cast 同档。
	root, err := signedPost(hgAPIHost+"/novel/player/album_detail/v1/", v5Device("cast"), body, "cast", 0,
		map[string]string{
			"User-Agent":    "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)",
			"Accept":        "application/json",
			"Content-Type":  "application/json; charset=utf-8",
			"X-XS-From-Web": "0",
			"Sdk-Version":   "2",
		})
	if err != nil {
		return albumInfoResult{}, err
	}
	return parseAlbumInfo(root), nil
}

// parseAlbumInfo 解析 album_detail 响应并登记合集 vid（取流自动换 PUGC 语义）。
func parseAlbumInfo(root map[string]any) albumInfoResult {
	data := asMap(root["data"])
	ad := asMap(data["album_data"])
	vdd := asMap(data["video_detail_data"])
	var vids []string
	/* 目录项自带的 video_list 里 vid 是空的，只有 video_detail_data 里那个（第一个
	   子作品）才是真 vid；每个子作品的 series_id_str 与其 vid 完全一致
	   （content_type 1001 的 PUGC 子作品，series 号即播放号），其余项用它顶上。 */
	for _, rawItem := range asSlice(ad["video_detail_list"]) {
		it := asMap(rawItem)
		sid := asString(it["series_id_str"])
		if sid == "" {
			sid = asString(it["series_id"])
		}
		vid := ""
		if one := asMap(vdd[sid]); one != nil {
			wl := asSlice(asMap(one["video_data"])["video_list"])
			if len(wl) > 0 {
				vid = asString(asMap(wl[0])["vid"])
			}
		}
		if vid == "" {
			vid = sid
		}
		if vid != "" {
			vids = append(vids, vid)
		}
	}
	// episode_entrance_text 是数组（['合集', 标题, '更新至10集']），挑带「集」的那条当标签。
	pickLabel := func(v any) string {
		label := ""
		for _, e := range asSlice(v) {
			if t := asString(e); strings.Contains(t, "集") {
				label = t
			}
		}
		return label
	}
	label := pickLabel(ad["episode_entrance_text"])
	if label == "" {
		label = pickLabel(ad["sub_title_list"])
	}
	if label == "" && len(vids) > 0 {
		label = fmt.Sprintf("共 %d 集", len(vids))
	}
	markAlbumVids(vids)
	return albumInfoResult{
		Vids: vids, Title: asString(ad["title"]), Cover: asString(ad["cover"]),
		Label: label, EpisodeCnt: toInt(ad["episode_cnt"]),
	}
}

// mapVidsToEpisodes 详情页顺带把 vid → episode_id 映射记下，播放时直接用，省一次分集查询。
func mapVidsToEpisodes(seriesID string, vids []string) {
	eps := episodesFromHGFetch(seriesID)
	if len(eps) == 0 || len(eps) != len(vids) {
		return
	}
	epCacheMu.Lock()
	for i, e := range eps {
		if e.ID != "" {
			vidEpCache[vids[i]] = e.ID
		}
	}
	for len(vidEpCache) > 5000 {
		for k := range vidEpCache {
			delete(vidEpCache, k)
			break
		}
	}
	epCacheMu.Unlock()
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
	root, err := hgParseJSONBytes(fr.Body)
	if err != nil {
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
		likes := toInt(common["digg_count"])
		if v, ok := stats["like_count"]; ok && v != nil {
			likes = toInt(v)
		}
		if v, ok := stats["digg_count"]; ok && v != nil {
			likes = toInt(v)
		}
		cc := strings.TrimSpace(content)
		if r := []rune(cc); len(r) > 2000 {
			cc = string(r[:2000])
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
	case int:
		return x != 0
	case int64:
		return x != 0
	case json.Number:
		return string(x) != "0" && string(x) != ""
	case string:
		return x == "true" || x == "1"
	}
	return false
}

// ---------- 弹幕 ----------

// parseDanmaku 按原版规则过滤弹幕并算 nextMS：
//   - common.status !== 1 的（已删除）不显示；
//   - 文本控制字符/行分隔符换空格后 trim，空文本丢弃；
//   - 只收 [start, end) 内、id 非空且不重复的，最多 90 条；
//   - end = min(extra.next_query_danmaku_list_time || duration, duration)，
//     next <= start 时回退 duration，nextMS 回 end（不是上游原值）。
func parseDanmaku(root map[string]any, start, duration int) ([]map[string]any, int64) {
	data := asMap(root["data"])
	extra := asMap(data["extra"])
	next := toInt64(extra["next_query_danmaku_list_time"])
	if next == 0 {
		next = int64(duration)
	}
	if next <= int64(start) {
		next = int64(duration)
	}
	end := next
	if end > int64(duration) {
		end = int64(duration)
	}
	items := []map[string]any{}
	seen := map[string]bool{}
	for _, w := range asSlice(data["data_list"]) {
		cm := asMap(asMap(w)["comment"])
		if cm == nil {
			continue
		}
		common := asMap(cm["common"])
		if toInt(common["status"]) != 1 { // 与原版一致：删掉的弹幕不显示
			continue
		}
		t := toInt64(asMap(cm["expand"])["offset_time"])
		rawText, _ := asMap(common["content"])["text"].(string)
		text := strings.TrimSpace(strings.Map(func(r rune) rune {
			if r <= 0x1f || r == '\u2028' || r == '\u2029' {
				return ' '
			}
			return r
		}, rawText))
		id := asString(cm["comment_id"])
		if id == "" || text == "" || t < int64(start) || t >= end || seen[id] {
			continue
		}
		seen[id] = true
		items = append(items, map[string]any{"id": id, "text": text, "timeMS": t})
		if len(items) >= 90 {
			break
		}
	}
	return items, end
}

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
	items, nextMS := parseDanmaku(root, start, duration)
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

// cast 接口多域名回退（原版 cast.js HOSTS 顺序 a/c/b），签名 73532 版。
var hgCastHosts = []string{
	"https://api5-normal-sinfonlinea.fqnovel.com",
	"https://api5-normal-sinfonlinec.fqnovel.com",
	"https://api5-normal-sinfonlineb.fqnovel.com",
}

const hgCastUA = "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"

// castRequest 签名请求 cast 系接口：多域名回退、非 2xx/非 JSON/code!==0 换域名，
// 响应保 19 位 ID 精度。全挂返回 nil，调用方静默降级为空数组。
func castRequest(path string, extra map[string]string, body []byte) map[string]any {
	for _, host := range hgCastHosts {
		values := v5Device("cast")
		for k, v := range extra {
			values[k] = v
		}
		reqURL, headers := SignWithMillis(host+path, values, body, time.Now().UnixMilli())
		headers["User-Agent"] = hgCastUA
		headers["Accept"] = "application/json"
		headers["x-ss-dp"] = "8662"
		headers["lc"] = "101"
		opts := fetchOptions{Headers: headers, Proxy: cfg.BackendProxy, Timeout: 15 * time.Second, MaxBytes: 8 << 20}
		if body != nil {
			opts.Method = "POST"
			opts.Body = body
			headers["Content-Type"] = "application/json"
		}
		fr, err := curlFetch(reqURL, opts)
		if err != nil || fr == nil || fr.Status < 200 || fr.Status >= 300 || len(fr.Body) == 0 || fr.Body[0] != '{' {
			continue
		}
		root, err := hgParseJSONBytes(fr.Body)
		if err != nil {
			continue
		}
		if code, ok := root["code"]; ok && toInt(code) != 0 {
			continue
		}
		if _, ok := root["code"]; !ok {
			continue // 原版 Number(j.code ?? -1) === 0 才认
		}
		return root
	}
	return nil
}

func httpsAvatar(v string) string {
	if strings.HasPrefix(v, "http:") {
		return "https:" + v[len("http:"):]
	}
	return v
}

var reRolePrefix = regexp.MustCompile(`^饰\s*`)

// celebrityActors 真人剧演员：video_detail.celebrities[]（duty 空，前端显示「角色 + 本名」）。
func celebrityActors(vdata map[string]any) []map[string]any {
	actors := []map[string]any{}
	for _, cel := range asSlice(vdata["celebrities"]) {
		m := asMap(cel)
		name := asString(m["nickname"])
		if name == "" {
			name = asString(m["name"])
		}
		if name == "" {
			continue
		}
		role := asString(m["sub_title"])
		if role == "" {
			role = asString(m["role_name"])
		}
		actors = append(actors, map[string]any{
			"name": name, "duty": "",
			"role":   reRolePrefix.ReplaceAllString(role, ""),
			"avatar": httpsAvatar(asString(m["avatar"])),
			"uid":    uidFromSchema(asString(m["schema"])),
			"encId":  asString(m["encrypted_celebrity_id"]),
			"intro":  asString(m["intro"]),
		})
	}
	return actors
}

// mergeCastGroups 并入 celebrity/list 分组（主演/配角/出品方）：
// 已有真人演员时只补「出品方」一组（其余会和 role 演员重复、还会冒出编剧/导演），
// 没有演员（漫剧等）时取全部分组。按姓名去重，出品方永远排第一。
func mergeCastGroups(actors []map[string]any, groups []any) []map[string]any {
	producerOnly := len(actors) > 0
	seen := map[string]bool{}
	for _, a := range actors {
		seen[asString(a["name"])] = true
	}
	for _, group := range groups {
		gm := asMap(group)
		duty := asString(gm["group_type"])
		if producerOnly && duty != "出品方" {
			continue
		}
		for _, u := range asSlice(gm["ugc_user_infos"]) {
			um := asMap(u)
			base := asMap(um["base_info"])
			// 出品方字段在 base_info.user_name / user_avatar（不是 name/avatar_thumb）。
			name := asString(base["user_name"])
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			uid := asString(um["user_id"])
			if uid == "" {
				uid = asString(base["user_id"])
			}
			actors = append(actors, map[string]any{
				"name": name, "duty": duty, "role": "",
				"avatar": httpsAvatar(asString(base["user_avatar"])),
				"uid":    uid, "encId": "", "intro": asString(base["description"]),
			})
		}
	}
	// 排序：出品方 → 主演 → 配角 → 其它；同组内保持原顺序（稳定排序）。
	dutyRank := map[string]int{"出品方": 0, "主演": 1, "配角": 2}
	sort.SliceStable(actors, func(i, j int) bool {
		ri, oki := dutyRank[asString(actors[i]["duty"])]
		if !oki {
			ri = 9
		}
		rj, okj := dutyRank[asString(actors[j]["duty"])]
		if !okj {
			rj = 9
		}
		return ri < rj
	})
	return actors
}

func getCast(seriesID string) (map[string]any, error) {
	if !regexp.MustCompile(`^\d+$`).MatchString(seriesID) {
		return map[string]any{"contentType": 0, "actors": []map[string]any{}}, nil
	}
	body := []byte(`{"series_id":"` + seriesID + `"}`)
	vd := castRequest("/novel/player/video_detail/v1/", nil, body)
	vdata := asMap(asMap(vd["data"])["video_data"])
	contentType := toInt(vdata["content_type"])
	actors := celebrityActors(vdata)
	/* celebrity/list?list_type=3（主演/配角/出品方分组）：
	   漫剧 video_detail 没有 celebrities，这里取全部分组作为演员表；
	   真人剧已有演员+角色但不含出品方，这里只补「出品方」一组。 */
	if len(actors) == 0 || contentType == 1 {
		lr := castRequest("/reading/user/celebrity/list/v1/", map[string]string{
			"series_id": seriesID, "list_type": "3", "offset": "0", "count": "50",
		}, nil)
		actors = mergeCastGroups(actors, asSlice(asMap(lr["data"])["main_creator_user_list"]))
	} else {
		actors = mergeCastGroups(actors, nil)
	}
	if actors == nil {
		actors = []map[string]any{}
	}
	return map[string]any{"contentType": contentType, "actors": actors}, nil
}

func uidFromSchema(schema string) string {
	u, err := url.Parse(schema)
	if err != nil {
		return ""
	}
	return u.Query().Get("uid")
}

// normalizeCover 把带签名的 HEIC 原图地址换成网站列表在用的 JPEG 模板
// （原版 cast.js 同款）：p*-reading-sign.fqnovelpic.com/…~tplv-*.heic 换域名+换模板，
// 换不动原样返回。注意演员/出品方头像不走这里（只 http→https，出品方 tos 头像换域名会 403）。
func normalizeCover(cover string) string {
	u := httpsAvatar(cover)
	re := regexp.MustCompile(`^https://(p\d+)-reading-sign\.fqnovelpic\.com(/.*)$`)
	m := re.FindStringSubmatch(u)
	if m == nil {
		return u
	}
	path := strings.SplitN(m[2], "?", 2)[0]
	path = regexp.MustCompile(`~tplv-[^/]*$`).ReplaceAllString(path, "~tplv-shrink:640:0.image")
	return "https://" + m[1] + "-novel.byteimg.com" + path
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

// parseProfileWorks 漫剧角色参演作品：data.data_list[].video（注意 data 层）。
func parseProfileWorks(root map[string]any) []map[string]any {
	works := []map[string]any{}
	for _, w := range asSlice(asMap(root["data"])["data_list"]) {
		video := asMap(asMap(w)["video"])
		if video == nil {
			continue
		}
		common := asMap(video["common"])
		title := asString(common["title"])
		sid := asString(video["video_id"])
		if title == "" || !regexp.MustCompile(`^\d+$`).MatchString(sid) {
			continue
		}
		var subs []string
		for _, s := range asSlice(asMap(video["expand"])["sub_title_list"]) {
			if t := asString(asMap(s)["text"]); t != "" {
				subs = append(subs, t)
			}
		}
		works = append(works, map[string]any{
			"title": title, "cover": normalizeCover(asString(common["cover"])),
			"seriesId": sid, "copyright": "", "subTitle": strings.Join(subs, "·"),
			"playCnt": toInt(asMap(video["stat"])["play_cnt"]),
		})
	}
	return works
}

// parseCelebrityWorks 真人剧演员参演作品：data.works 是以 encId 为键的对象，
// 每项挂 video_list（不是数组，直接 asSlice 会吞成空）。
func parseCelebrityWorks(root map[string]any) []map[string]any {
	works := []map[string]any{}
	worksObj := asMap(asMap(root["data"])["works"])
	keys := make([]string, 0, len(worksObj))
	for k := range worksObj {
		keys = append(keys, k)
	}
	sort.Strings(keys) // 单键为常态；多键时定序，避免 map 迭代随机
	for _, k := range keys {
		for _, v := range asSlice(asMap(worksObj[k])["video_list"]) {
			vm := asMap(v)
			title := asString(vm["title"])
			if title == "" {
				continue
			}
			works = append(works, map[string]any{
				"title": title, "cover": normalizeCover(asString(vm["cover"])),
				"seriesId": asString(vm["series_id"]), "copyright": asString(vm["copyright"]),
				"subTitle": asString(vm["sub_title"]), "playCnt": toInt(vm["play_cnt"]),
			})
		}
	}
	return works
}

func getActorWorks(uid, encID string) []map[string]any {
	// 漫剧角色（uid）：有结果直接返回，不再叠 encId 的（原版同款）。
	if uid != "" && regexp.MustCompile(`^\d+$`).MatchString(uid) {
		root := castRequest("/novel/commentapi/user/profile/"+url.PathEscape(uid)+"/v1/",
			map[string]string{"aid": "8662"}, nil)
		if works := parseProfileWorks(root); len(works) > 0 {
			return works
		}
	}
	// 真人剧演员（encrypted_celebrity_id）
	if encID != "" {
		root := castRequest("/reading/user/celebrity/works/v1/", map[string]string{
			"encrypted_celebrity_ids": encID, "offset": "0", "count": "20", "req_scene": "0",
		}, nil)
		return parseCelebrityWorks(root)
	}
	return []map[string]any{}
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
	root, perr := hgParseJSONBytes(fr.Body)
	if perr != nil {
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

// normalizeQuality 归一画质参数：auto（默认，最高档）/ 360 / 480 / 720 / 1080。
// 接受带 p 后缀的写法（720p），其余一律按 auto，不让非法值打挂取流。
func normalizeQuality(raw string) string {
	q := strings.ToLower(strings.TrimSpace(raw))
	q = strings.TrimSuffix(q, "p")
	switch q {
	case "360", "480", "720", "1080":
		return q
	default:
		return "auto"
	}
}

func fetchFromHGFetch(episodeID string, album bool, quality string) (map[string]any, error) {
	quality = normalizeQuality(quality)
	// 画质透传给取流 signer：auto 不带参数（与旧行为逐字一致）；
	// 指定档位时先按档位数字传，signer 若按 definition 命名（720p）认档并报错，
	// 再换 720p 形式重试一次。无该档时 signer 就近回退（不高于所选的最高档，
	// 没有则最低档），回退规则与各客户端本地选档一致。
	forms := []string{""}
	if quality != "auto" {
		forms = []string{quality, quality + "p"}
	}
	var lastErr error
	for _, form := range forms {
		u := fmt.Sprintf("%s/play?episode=%s&album=%d", strings.TrimRight(cfg.HGFetchURL, "/"), url.QueryEscape(episodeID), boolInt(album))
		if form != "" {
			u += "&quality=" + url.QueryEscape(form)
		}
		fr, err := curlFetch(u, fetchOptions{Timeout: 30 * time.Second, MaxBytes: 1 << 20})
		if err != nil {
			return nil, err
		}
		root, perr := hgParseJSONBytes(fr.Body)
		if perr != nil {
			return nil, fmt.Errorf("取流返回格式错误: %s", truncate(string(fr.Body), 100))
		}
		if msg := asString(root["error"]); msg != "" {
			lastErr = fmt.Errorf("%s", msg)
			// 只有「档位不认」类错误才换一种写法重试，其余错误直接报
			if form == "" || !strings.Contains(strings.ToLower(msg), "quality") {
				return nil, lastErr
			}
			continue
		}
		return root, nil
	}
	return nil, lastErr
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
	root, perr := hgParseJSONBytes(fr.Body)
	if perr != nil {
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
	album = album || isAlbumVid(epID) // 详情走过 album_detail 的直接按合集语义取
	reqQuality := normalizeQuality(c.query("quality"))
	got, err := fetchFromHGFetch(epID, album, reqQuality)
	if err != nil && !album {
		got, err = fetchFromHGFetch(epID, true, reqQuality) // 合集语义兜底
		if err == nil {
			markAlbumVids([]string{epID}) // 命中后登记，下次一步到位
		}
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

// streamCacheDir 红果转封装缓存目录（/tmp 下，重启即清，但长跑会堆）。
func streamCacheDir() string {
	return filepath.Join(os.TempDir(), "veyra-stream")
}

// sweepStreamCache 转封装缓存自清理：超 TTL（默认 7 天）删，
// 总量超上限（默认 2GB，VEYRA_STREAM_CACHE_MAX_GB 可调）按最旧删到上限内。
// 只删缓存目录里的 mp4，不动任何原文件。
func sweepStreamCache() {
	dir := streamCacheDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	ttlDays := envInt64("VEYRA_STREAM_CACHE_TTL_DAYS", 7)
	if ttlDays <= 0 {
		ttlDays = 7
	}
	maxGB := 2.0
	if v := strings.TrimSpace(os.Getenv("VEYRA_STREAM_CACHE_MAX_GB")); v != "" {
		if f, err := strconv.ParseFloat(v, 64); err == nil && f > 0 {
			maxGB = f
		}
	}
	maxBytes := int64(maxGB * (1 << 30))
	cutoff := time.Now().Add(-time.Duration(ttlDays) * 24 * time.Hour)
	type cacheFile struct {
		path string
		size int64
		mod  time.Time
	}
	var files []cacheFile
	var total int64
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".mp4") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		path := filepath.Join(dir, e.Name())
		if info.ModTime().Before(cutoff) {
			_ = os.Remove(path)
			continue
		}
		files = append(files, cacheFile{path, info.Size(), info.ModTime()})
		total += info.Size()
	}
	if total <= maxBytes {
		return
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.Before(files[j].mod) })
	for _, f := range files {
		if total <= maxBytes {
			break
		}
		// 正在下发/刚转封装完的别删（5 分钟内动过）
		if time.Since(f.mod) < 5*time.Minute {
			continue
		}
		if err := os.Remove(f.path); err == nil {
			total -= f.size
		}
	}
}

// startStreamCacheSweeper 启动扫一次，之后每 6 小时扫一次。
func startStreamCacheSweeper() {
	go func() {
		sweepStreamCache()
		ticker := time.NewTicker(6 * time.Hour)
		defer ticker.Stop()
		for range ticker.C {
			sweepStreamCache()
		}
	}()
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
	quality := normalizeQuality(c.query("quality"))
	keyPart := vid
	if keyPart == "" {
		keyPart = series + "-" + episode
	}
	// 转封装缓存按画质分开：切了画质不能复用旧档位的文件
	keyPart += "-" + quality
	re := regexp.MustCompile(`[^a-zA-Z0-9_-]`)
	streamDir := streamCacheDir()
	_ = os.MkdirAll(streamDir, 0o755)
	outFile := filepath.Join(streamDir, re.ReplaceAllString(keyPart, "")+".mp4")
	if st, err := os.Stat(outFile); err == nil && st.Size() > 100000 {
		now := time.Now()
		_ = os.Chtimes(outFile, now, now) // 命中刷新 mtime，TTL/上限按最近使用算
		http.ServeFile(c.W, c.R, applePlayableFile(outFile, streamDir))
		return
	}
	epID := resolveEpisodeID(vid, series, episode, title)
	if epID == "" {
		jsonErr(c, 502, "定位剧集失败")
		return
	}
	album = album || isAlbumVid(epID)
	got, err := fetchFromHGFetch(epID, album, quality)
	if err != nil && !album {
		got, err = fetchFromHGFetch(epID, true, quality)
		if err == nil {
			markAlbumVids([]string{epID})
		}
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
	http.ServeFile(c.W, c.R, applePlayableFile(outFile, streamDir))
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

// 匿名设备注册：硬编码身份被上游判死后注册新身份重试，防详情只剩3集预览。
var hgIdentMu sync.Mutex
var hgIdentID, hgIdentIID string

func hgRandHex(n int) string { b := make([]byte, n); rand.Read(b); return fmt.Sprintf("%X", b) }
func registerHgDevice() bool {
	now := time.Now().UnixMilli()
	header := map[string]any{"display_name": "红果免费短剧", "aid": 8662, "app_version": "7.3.5.32", "version_code": 73532, "manifest_version_code": 73532, "update_version_code": 73532, "channel": "update_64", "package": "com.phoenix.read", "app_language": "zh", "os": "Android", "os_version": "16", "os_api": 36, "device_model": "25053RT47C", "device_brand": "Redmi", "device_manufacturer": "Xiaomi", "cpu_abi": "arm64-v8a", "density_dpi": 520, "display_density": "xxhdpi", "resolution": "2772x1280", "language": "zh", "timezone": 8, "access": "wifi", "openudid": strings.ToLower(hgRandHex(8)), "clientudid": hgRandHex(16), "cdid": hgRandHex(16), "region": "CN", "tz_name": "Asia/Shanghai", "tz_offset": 28800, "sim_region": "cn", "device_platform": "android", "not_request_sender": 0, "is_system_app": 0, "sdk_flavor": "china", "rom": "OS2.0", "rom_version": "BP2A.250605.031.A3"}
	body, _ := json.Marshal(map[string]any{"magic_tag": "ss_app_log", "header": header, "_gen_time": now})
	dev := v5DeviceRaw("cast")
	delete(dev, "device_id")
	delete(dev, "iid")
	dev["req_id"] = hgRandHex(16)
	dev["_rticket"] = fmt.Sprint(now)
	keys := []string{}
	for k := range dev {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := []string{}
	for _, k := range keys {
		parts = append(parts, k+"="+url.QueryEscape(dev[k]))
	}
	for _, proxy := range []string{cfg.BackendProxy, ""} {
		fr, err := curlFetch("https://log.snssdk.com/service/2/device_register/?"+strings.Join(parts, "&"), fetchOptions{Method: "POST", Body: body, Headers: map[string]string{"User-Agent": "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)", "Content-Type": "application/json; charset=utf-8", "Accept": "application/json"}, Proxy: proxy, Timeout: 20 * time.Second, MaxBytes: 1 << 20})
		if err != nil || fr == nil {
			log.Printf("[detail] device_register 失败 proxy=%v err=%v", proxy != "", err)
			continue
		}
		if ok := hgIdentFromRegister(fr.Body); ok {
			return true
		}
		log.Printf("[detail] device_register 无身份 proxy=%v status=%d body=%s", proxy != "", fr.Status, truncate(string(fr.Body), 160))
	}
	return false
}
func hgIdentFromRegister(b []byte) bool {
	root, err := hgParseJSONBytes(b)
	if err != nil {
		return false
	}
	did := asString(root["device_id_str"])
	if did == "" {
		did = asString(root["device_id"])
	}
	iid := asString(root["install_id_str"])
	if iid == "" {
		iid = asString(root["install_id"])
	}
	if did == "" || iid == "" || did == "0" || iid == "0" {
		return false
	}
	hgIdentMu.Lock()
	hgIdentID, hgIdentIID = did, iid
	hgIdentMu.Unlock()
	return true
}
