package main

// 内容聚合模块：红果公开站（hongguoduanju.com）的目录 / 分类 / 搜索 / 标签 / 封面代理 / 剧名反查。
// 由 server/hongguo-content.js 与 index.js、hongguo-app.js(searchSeries) 完整移植到 Go。
//
// 设计要点：
//   - 上游 19 位 series_id 超过 JS 安全整数，必须全链路以字符串传输。
//     解析统一走 cgParseJSON -> hongguo.go 的 normalizeNumbers（>=16 位整数转字符串）。
//   - 页面数据嵌在 _ROUTER_DATA = {...} 中，用大括号配平提取（复用 extractJSONObject）。
//   - 网络统一走系统 curl（curlText/curlFetch），代理取 settingsStore 的 backendProxy。
//   - 任一环节失败都返回带 items:[] 的合法 JSON，不 panic。

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const cgSite = "https://hongguoduanju.com"

var (
	cgReNamespaced = regexp.MustCompile(`^(short|comic):(.+)$`)
	cgReSlug       = regexp.MustCompile(`^[a-z0-9-]{1,80}$`)
	cgReNumericID  = regexp.MustCompile(`^\d{1,30}$`)
	cgReAllDigits  = regexp.MustCompile(`^\d+$`)
	cgReNonDigits  = regexp.MustCompile(`[^0-9]`)
	cgReDigits     = regexp.MustCompile(`\d+`)

	// 季号后缀：第N季 / 第N部（支持中文数字与尾部标点）。
	cgReSeasonSuffix = regexp.MustCompile(`第\s*([0-9零〇一二两兩三四五六七八九十百]+)\s*[季部][\p{P}\s]*$`)
	cgReSeasonTail   = regexp.MustCompile(`第\s*[0-9零〇一二两三四五六七八九十百]+\s*[季部]$`)
	cgReWhitespace   = regexp.MustCompile(`\s+`)
	cgReNormStrip    = regexp.MustCompile(`[\s\p{P}]+`)
	cgReEndSpecial   = regexp.MustCompile(`[篇传纪录]$`)

	cgReURLUS      = regexp.MustCompile(`(?i)\\u002F`)
	cgReURLUA      = regexp.MustCompile(`(?i)\\u0026`)
	cgReSlugPrefix = regexp.MustCompile(`^(short|comic):`)
	cgReAVIFBrand  = regexp.MustCompile(`avif|avis`)

	cgReScript     = regexp.MustCompile(`(?i)<script\b[^>]*>`)
	cgReAttrDQuote = regexp.MustCompile(`(?i)\sdata-fn-name="([^"]*)"`)
	cgReAttrSQuote = regexp.MustCompile(`(?i)\sdata-fn-name='([^']*)'`)
	cgReArgsDQuote = regexp.MustCompile(`(?i)\sdata-fn-args="([^"]*)"`)
	cgReArgsSQuote = regexp.MustCompile(`(?i)\sdata-fn-args='([^']*)'`)

	cgReNovelSign       = regexp.MustCompile(`^https://(p\d+)-novel-sign\.byteimg\.com(/novel-pic/.*)$`)
	cgReReadingSignHEIC = regexp.MustCompile(`^https://(p\d+)-reading-sign\.fqnovelpic\.com(/novel-pic/.*\.heic(?:\?.*)?)$`)
	cgReTplvSuffix      = regexp.MustCompile(`~tplv-[^/]*$`)
)

var (
	cgCNNum        = []string{"一", "二", "三", "四", "五", "六", "七", "八", "九", "十"}
	cgCNSpecial    = []string{"番外", "外传", "前传", "特别篇"}
	cgSpecialWords = []string{"番外", "外传", "前传", "特别", "续集", "终章", "完结"}
	cgCNDigit      = map[rune]int{
		'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3,
		'四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
	}
)

const (
	cgProbeSeasonCap = 200
	cgSuggestTTL     = 60 * 1000 // ms
	cgSuggestMax     = 200
)

// cgSuggestCache 输入联想的 60s 轻量缓存。
var cgSuggestCache = struct {
	mu   sync.Mutex
	data map[string]cgSuggestEntry
}{data: map[string]cgSuggestEntry{}}

type cgSuggestEntry struct {
	At    int64
	Items []map[string]any
}

type cgQuery struct {
	Type string
	Slug string
	Page int
}

// ---------------- 基础解析工具 ----------------

// cgParseJSON 解析 JSON 并保住 19 位 id（normalizeNumbers 由 hongguo.go 提供）。
func cgParseJSON(text string) (any, error) {
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	return normalizeNumbers(v), nil
}

// cgRouterData 从 HTML 中提取 _ROUTER_DATA（比 hongguo.go 的入口更宽松，配平仍复用它）。
func cgRouterData(html string) map[string]any {
	marker := strings.Index(html, "_ROUTER_DATA")
	if marker < 0 {
		return nil
	}
	first := strings.Index(html[marker:], "{")
	if first < 0 {
		return nil
	}
	return extractJSONObject(html, marker+first)
}

// cgCleanUrl 还原站方转义的封面地址。
func cgCleanUrl(v string) string {
	s := strings.ReplaceAll(v, `\/`, "/")
	s = cgReURLUS.ReplaceAllString(s, "/")
	s = cgReURLUA.ReplaceAllString(s, "&")
	s = strings.ReplaceAll(s, "&amp;", "&")
	return s
}

func cgText(v any) string { return asString(v) }

func cgPageNumber(v string) (int, error) {
	if strings.TrimSpace(v) == "" {
		return 1, nil
	}
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil || n < 1 || n > 100 {
		return 0, errors.New("页码必须是 1–100 的整数")
	}
	return n, nil
}

func cgFirstNonEmpty(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if s := asString(m[k]); s != "" {
			return s
		}
	}
	return ""
}

func cgFirstNonNull(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			return v
		}
	}
	return nil
}

func cgCloneMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

func cgCardSlice(v any) []map[string]any {
	out := []map[string]any{}
	for _, raw := range asSlice(v) {
		if m := asMap(raw); m != nil {
			out = append(out, m)
		}
	}
	return out
}

func cgUnique(in []string) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

func cgMin(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func cgBool(v any) bool {
	b, _ := v.(bool)
	return b
}

// ---------------- 分类 / 榜单解析 ----------------

func cgNormalizeQuery(typeRaw, slug, tab, pageRaw string) (cgQuery, error) {
	typ := strings.ToLower(strings.TrimSpace(typeRaw))
	slug = strings.TrimSpace(slug)
	tab = strings.TrimSpace(tab)
	// 旧 WebUI 的 tab=slug 仅表示短剧题材；tab=1 是短剧精选。
	if slug == "" && tab != "" && tab != "1" {
		typ = "short"
		slug = tab
	}
	if m := cgReNamespaced.FindStringSubmatch(slug); m != nil {
		typ, slug = m[1], m[2]
	}
	if typ == "" {
		typ = "short"
	}
	if typ != "short" && typ != "comic" && typ != "all" {
		return cgQuery{}, errors.New("type 必须是 short、comic 或 all")
	}
	if slug != "" && !cgReSlug.MatchString(slug) {
		return cgQuery{}, errors.New("无效题材 slug")
	}
	page, err := cgPageNumber(pageRaw)
	if err != nil {
		return cgQuery{}, err
	}
	return cgQuery{Type: typ, Slug: slug, Page: page}, nil
}

func cgCategoryURL(q cgQuery) string {
	var u string
	if q.Slug != "" {
		route := "real-drama"
		if q.Type == "comic" {
			route = "comic-drama"
		}
		u = cgSite + "/category/" + route + "/" + url.PathEscape(q.Slug)
	} else if q.Type == "comic" {
		u = cgSite + "/rank/hot-comic-drama"
	} else {
		// short 与 all 都落到短剧精选；all 的两路合并由 cgMergedCategory 处理。
		u = cgSite + "/category?tab=1&sort_type=1"
	}
	if q.Type == "comic" && q.Slug == "" {
		return u + "?page=" + strconv.Itoa(q.Page)
	}
	if q.Page > 1 {
		sep := "?"
		if strings.Contains(u, "?") {
			sep = "&"
		}
		return u + sep + "page=" + strconv.Itoa(q.Page)
	}
	return u
}

func cgTagTextList(v any) []string {
	out := []string{}
	for i, item := range asSlice(v) {
		if i >= 5 {
			break
		}
		var s string
		if m := asMap(item); m != nil {
			s = asString(m["name"])
		} else {
			s = asString(item)
		}
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

// cgParseCard 把一条 loader 行转成统一卡片（id 保证是字符串）。
func cgParseCard(input any) map[string]any {
	outer := asMap(input)
	o := asMap(outer["video_data"])
	if o == nil {
		o = outer
	}
	if o == nil {
		o = map[string]any{}
	}
	info := asMap(o["series_episode_info"])
	count := toInt64(o["episode_cnt"])
	if count == 0 {
		count = toInt64(info["episode_cnt"])
	}
	title := cgFirstNonEmpty(o, "series_name", "series_title", "title")
	if title == "" && outer != nil {
		title = asString(outer["name"])
	}
	badge := asString(o["episode_right_text"])
	if badge == "" {
		if count > 0 {
			badge = fmt.Sprintf("全 %d 集", count)
		} else {
			badge = asString(o["badge"])
		}
	}
	return map[string]any{
		"id":          cgFirstNonEmpty(o, "series_id", "id"),
		"title":       title,
		"cover":       cgCleanUrl(cgFirstNonEmpty(o, "series_cover", "cover", "horizontal_cover", "vertical_cover")),
		"description": cgFirstNonEmpty(o, "series_intro", "description"),
		"badge":       badge,
		"score":       cgFirstNonEmpty(o, "score", "heatText"),
		"tags":        cgTagTextList(cgFirstNonNull(o, "tags", "category_list")),
	}
}

func cgValidItems(rows []any, mapper func(any) map[string]any) []map[string]any {
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, row := range rows {
		item := mapper(row)
		if item == nil {
			continue
		}
		id := asString(item["id"])
		if !cgReNumericID.MatchString(id) || asString(item["title"]) == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, item)
	}
	return out
}

// cgRouterSection 在 loaderData 中定位含 recommendList 的区块。
func cgRouterSection(html string) (map[string]any, error) {
	data := cgRouterData(html)
	if data == nil {
		return nil, errors.New("页面没有内容数据")
	}
	loader := asMap(data["loaderData"])
	preferred := asMap(loader["category_page"])
	if preferred == nil || asSlice(preferred["recommendList"]) == nil {
		preferred = asMap(loader["category_$"])
	}
	if preferred != nil && asSlice(preferred["recommendList"]) != nil {
		return preferred, nil
	}
	for _, raw := range loader {
		section := asMap(raw)
		if section == nil {
			continue
		}
		if asSlice(section["recommendList"]) != nil {
			return section, nil
		}
		if cd := asMap(section["categoryData"]); cd != nil && asSlice(cd["recommendList"]) != nil {
			return cd, nil
		}
	}
	return nil, errors.New("页面数据结构已变化")
}

func cgParseTags(section map[string]any, typ string) []map[string]any {
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, raw := range asSlice(section["selectorList"]) {
		row := asMap(raw)
		if row == nil || asString(row["row_id"]) != "1" {
			continue
		}
		for _, rawEntry := range asSlice(row["items"]) {
			entry := asMap(rawEntry)
			if entry == nil {
				continue
			}
			// 站方给的 id 可能已带 short:/comic: 前缀，先剥一层再拼 type:slug。
			slug := cgReSlugPrefix.ReplaceAllString(asString(entry["selector_item_id"]), "")
			name := asString(entry["show_name"])
			if name == "" {
				name = asString(entry["selector_item_name"])
			}
			ids := asSlice(entry["category_json_ids"])
			if !cgReSlug.MatchString(slug) || name == "" || len(ids) == 0 || seen[slug] {
				continue
			}
			seen[slug] = true
			out = append(out, map[string]any{"slug": typ + ":" + slug, "name": name, "group": typ})
		}
	}
	return out
}

func cgParseNext(section map[string]any, page, count int) (any, error) {
	pagination := asMap(section["pagination"])
	actual := page
	if v, ok := pagination["pageNum"]; ok {
		actual = toInt(v)
	}
	if actual != page {
		return nil, errors.New("分类分页未正确返回")
	}
	last := page
	if v, ok := pagination["totalPages"]; ok {
		last = toInt(v)
	}
	if last < 1 {
		last = page
	}
	if last > 100 {
		last = 100
	}
	if count > 0 && page < last {
		return page + 1, nil
	}
	return nil, nil
}

func cgParseCategory(html string, q cgQuery) (map[string]any, error) {
	if q.Type == "comic" && q.Slug == "" {
		return cgParseComicRank(html, q)
	}
	section, err := cgRouterSection(html)
	if err != nil {
		return nil, err
	}
	items := cgValidItems(asSlice(section["recommendList"]), cgParseCard)
	next, err := cgParseNext(section, q.Page, len(items))
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"items": items, "type": q.Type, "slug": q.Slug, "page": q.Page,
		"nextPage": next, "tabs": cgParseTags(section, q.Type),
	}, nil
}

func cgDecodeJSON(v any) (any, error) {
	if s, ok := v.(string); ok {
		return cgParseJSON(s)
	}
	return v, nil
}

// cgComicRankPayload 把榜单 payload 变成分类页结构。
func cgComicRankPayload(payload map[string]any, page int) (map[string]any, error) {
	if payload == nil {
		return nil, errors.New("漫剧榜单格式已变化")
	}
	if success, ok := payload["isSuccess"]; ok && success == false {
		return nil, errors.New("漫剧榜单暂不可用")
	}
	rankList := asSlice(payload["rankList"])
	if rankList == nil {
		return nil, errors.New("漫剧榜单格式已变化")
	}
	pagination := asMap(payload["pagination"])
	totalPages := toInt(pagination["totalPages"])
	actual := page
	if v, ok := pagination["pageNum"]; ok {
		actual = toInt(v)
	}
	if totalPages < 1 || actual != page {
		return nil, errors.New("漫剧分页信息异常")
	}
	items := cgValidItems(rankList, func(row any) map[string]any {
		o := asMap(row)
		count := toInt(o["episodeCount"])
		if count == 0 {
			count = len(asSlice(o["episodeVids"]))
		}
		badge := asString(o["heatText"])
		if count > 0 {
			badge = fmt.Sprintf("全 %d 集", count)
		}
		var rank any
		if n := toInt(o["rank"]); n != 0 {
			rank = n
		}
		return map[string]any{
			"id": cgFirstNonEmpty(o, "seriesId", "id"), "title": asString(o["title"]),
			"cover": cgCleanUrl(asString(o["cover"])), "description": asString(o["description"]),
			"badge": badge, "score": asString(o["heatText"]),
			"tags": cgTagTextList(o["tags"]), "rank": rank,
		}
	})
	var next any
	if len(items) > 0 && page < cgMin(totalPages, 100) {
		next = page + 1
	}
	return map[string]any{
		"items": items, "type": "comic", "slug": "", "page": page,
		"nextPage": next, "tabs": []any{},
	}, nil
}

func cgDecodeAttribute(v string) string {
	return strings.NewReplacer(
		"&quot;", `"`, "&#34;", `"`, "&#39;", "'",
		"&amp;", "&", "&lt;", "<", "&gt;", ">",
	).Replace(v)
}

func cgScriptTagAttr(tag string) (name, args string) {
	if m := cgReAttrDQuote.FindStringSubmatch(tag); m != nil {
		name = cgDecodeAttribute(m[1])
	} else if m := cgReAttrSQuote.FindStringSubmatch(tag); m != nil {
		name = cgDecodeAttribute(m[1])
	}
	if m := cgReArgsDQuote.FindStringSubmatch(tag); m != nil {
		args = cgDecodeAttribute(m[1])
	} else if m := cgReArgsSQuote.FindStringSubmatch(tag); m != nil {
		args = cgDecodeAttribute(m[1])
	}
	return
}

// cgParseComicRank 漫剧热榜：新改版数据挂在 _ROUTER_DATA.route.content，
// 老页面再从 script 的 data-fn-name/data-fn-args 兜底。
func cgParseComicRank(html string, q cgQuery) (map[string]any, error) {
	page := q.Page
	route := map[string]any{}
	if data := cgRouterData(html); data != nil {
		loader := asMap(data["loaderData"])
		if r := asMap(loader["rank_hot-comic-drama/page"]); r != nil {
			route = r
		}
	}
	if content, ok := route["content"]; ok {
		if payload, err := cgDecodeJSON(content); err == nil {
			if m := asMap(payload); m != nil && asSlice(m["rankList"]) != nil {
				return cgComicRankPayload(m, page)
			}
		}
	}
	for _, tag := range cgReScript.FindAllString(html, -1) {
		name, argsText := cgScriptTagAttr(tag)
		if name != "r" && name != "mergeLoaderData" {
			continue
		}
		argsVal, err := cgParseJSON(argsText)
		args := asSlice(argsVal)
		if err != nil || len(args) == 0 || asString(args[0]) != "rank_hot-comic-drama/page" {
			continue
		}
		var raw any
		if name == "r" && len(args) > 2 && asString(args[1]) == "content" {
			raw = args[2]
		} else if name == "mergeLoaderData" && len(args) > 1 {
			for _, cellRaw := range asSlice(args[1]) {
				cell := asMap(cellRaw)
				if cell == nil || asString(cell["key"]) != "content" || asString(cell["routerDataFnName"]) != "p" {
					continue
				}
				if rfa := asSlice(cell["routerDataFnArgs"]); len(rfa) > 0 {
					raw = rfa[0]
				}
			}
		}
		if raw == nil {
			continue
		}
		payload, err := cgDecodeJSON(raw)
		if err != nil {
			continue
		}
		if m := asMap(payload); m != nil {
			if result, err := cgComicRankPayload(m, page); err == nil {
				return result, nil
			}
		}
	}
	if asString(route["rankKey"]) != "comic" || toInt(route["pageNum"]) != page {
		return nil, errors.New("页面没有漫剧榜单数据")
	}
	return nil, errors.New("漫剧榜单延期数据尚未解析，请重试")
}

// ---------------- 搜索解析（与 APK HongguoSearch 同策略） ----------------

func cgSeasonBase(query string) string {
	loc := cgReSeasonSuffix.FindStringSubmatchIndex(query)
	if loc == nil {
		return query
	}
	base := strings.TrimSpace(query[:loc[0]])
	for base != "" {
		r, _ := utf8.DecodeLastRuneInString(base)
		if !unicode.IsSpace(r) && !unicode.IsPunct(r) {
			break
		}
		base = strings.TrimSpace(base[:len(base)-utf8.RuneLen(r)])
	}
	if base == "" {
		return query
	}
	return base
}

func cgLoose(v string) string {
	return strings.ToLower(cgReWhitespace.ReplaceAllString(v, ""))
}

func cgCNNumber(raw string) int {
	s := strings.TrimSpace(raw)
	if cgReAllDigits.MatchString(s) {
		n, _ := strconv.Atoi(s)
		return n
	}
	total, current := 0, 0
	for _, c := range s {
		if d, ok := cgCNDigit[c]; ok {
			current = d
			continue
		}
		if c == '十' {
			if current == 0 {
				current = 1
			}
			total += current * 10
			current = 0
			continue
		}
		if c == '百' {
			if current == 0 {
				current = 1
			}
			total += current * 100
			current = 0
			continue
		}
		return 0
	}
	return total + current
}

func cgChineseNumber(n int) string {
	d := []string{"零", "一", "二", "三", "四", "五", "六", "七", "八", "九"}
	if n < 10 {
		if n < 0 {
			return d[0]
		}
		return d[n]
	}
	if n < 100 {
		s := ""
		if n/10 >= 2 {
			s = d[n/10]
		}
		s += "十"
		if n%10 != 0 {
			s += d[n%10]
		}
		return s
	}
	rest := n % 100
	s := d[cgMin(n/100, 9)] + "百"
	if rest == 0 {
		return s
	}
	if rest < 10 {
		return s + "零" + d[rest]
	}
	return s + cgChineseNumber(rest)
}

func cgProbeTiers(maxSeason int) []int {
	out := []int{}
	capN := cgMin(maxSeason+5, cgProbeSeasonCap)
	for t := 5; t <= capN; t += 5 {
		out = append(out, t)
	}
	return out
}

func cgSpecialRemainder(rest string) bool {
	if rest == "" {
		return false
	}
	for _, w := range cgSpecialWords {
		if strings.Contains(rest, w) {
			return true
		}
	}
	runes := []rune(rest)
	return len(runes) <= 10 && !strings.HasPrefix(rest, "之") && !cgReEndSpecial.MatchString(rest)
}

func cgSeasonNumber(title string) int {
	m := cgReSeasonSuffix.FindStringSubmatch(title)
	if m == nil {
		return 0
	}
	return cgCNNumber(m[1])
}

// cgTitleKey 标题去重键：有季号按「季名基底 + 季号」，无季号按全名。
// 同系列不同季键不同（不误并）；无季号的合集/全集版与单季版键也不同。
func cgTitleKey(title string) string {
	if n := cgSeasonNumber(title); n > 0 {
		return "season|" + cgLoose(cgSeasonBase(title)) + "|" + strconv.Itoa(n)
	}
	return "title|" + cgLoose(title)
}

// cgTitleMatch 两标题是否同一部剧同一季：归一全名相等，或季名基底相等且季号相等。
// 无季号与有季号不算同季（「剧名」合集版不冒充「剧名第一季」），
// 无季号之间只认全名相等。
func cgTitleMatch(a, b string) bool {
	la, lb := cgLoose(a), cgLoose(b)
	if la == "" || lb == "" {
		return false
	}
	if la == lb {
		return true
	}
	na, nb := cgSeasonNumber(a), cgSeasonNumber(b)
	if na == 0 || na != nb {
		return false
	}
	return cgLoose(cgSeasonBase(a)) == cgLoose(cgSeasonBase(b))
}

func cgSuggestionQueries(base string) []string {
	queries := []string{base}
	baseLen := len([]rune(base))
	if baseLen <= 8 {
		queries = append(queries, base+"第", base+"季")
	}
	for _, n := range cgCNNum {
		if baseLen+len([]rune(n))+3 <= 12 {
			queries = append(queries, base+"第"+n+"季", base+"："+n+"季")
		}
	}
	if baseLen > 9 {
		for _, t := range cgProbeTiers(15) {
			queries = append(queries, base+"第"+cgChineseNumber(t)+"季")
		}
		for _, w := range cgCNSpecial {
			queries = append(queries, base+w)
		}
	}
	return cgUnique(queries)
}

func cgSeasonVariants(base string) []string {
	out := []string{}
	baseLen := len([]rune(base))
	for _, n := range cgCNNum {
		if baseLen+len([]rune(n))+3 <= 12 {
			out = append(out, base+"第"+n+"季")
		}
	}
	return out
}

func cgSearchType(genre any) string {
	switch asString(genre) {
	case "203":
		return "short"
	case "205":
		return "comic"
	}
	return ""
}

func cgSearchItemFromRow(row any, fallbackTitle string) map[string]any {
	outer := asMap(row)
	video := asMap(outer["video_data"])
	if video == nil {
		video = map[string]any{}
	}
	sid := asString(video["series_id"])
	id := sid
	if id == "" {
		id = asString(outer["keyword"]) // album / 预约项 id 放在 keyword
	}
	if !cgReNumericID.MatchString(id) {
		return nil
	}
	title := cgFirstNonEmpty(video, "series_title")
	if title == "" {
		title = asString(outer["name"])
	}
	if title == "" {
		title = fallbackTitle
	}
	if title == "" {
		return nil
	}
	count := toInt64(video["episode_cnt"])
	album := asString(outer["word_type"]) == "album"
	upcoming := !album && sid == ""
	badge := asString(video["episode_right_text"])
	if badge == "" {
		if count > 0 {
			badge = fmt.Sprintf("全 %d 集", count)
		} else if album {
			badge = "合集"
		} else if upcoming {
			badge = "待上线"
		}
	}
	cover := cgFirstNonEmpty(video, "series_cover", "cover", "cover_url", "series_cover_url",
		"thumb_url", "poster", "image", "cover_uri", "thumb_uri")
	if cover == "" {
		if cm := asMap(video["cover"]); cm != nil {
			cover = asString(cm["url"])
			if cover == "" {
				if ul := asSlice(cm["url_list"]); len(ul) > 0 {
					cover = asString(ul[0])
				}
			}
		}
	}
	return map[string]any{
		"id": id, "title": title, "cover": cgCleanUrl(cover),
		"description": asString(video["series_intro"]), "type": cgSearchType(video["genre"]),
		"badge": badge, "upcoming": upcoming, "episodeCount": count,
		"tags": cgTagTextList(cgFirstNonNull(video, "category_list", "tags")),
	}
}

// cgRunLimited 并发闸门：最多 limit 个任务同时飞，结果按输入顺序回填。
func cgRunLimited(n, limit int, fn func(int) string) []string {
	results := make([]string, n)
	if n == 0 {
		return results
	}
	if limit <= 0 {
		limit = 1
	}
	sem := make(chan struct{}, limit)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int) {
			defer wg.Done()
			defer func() { <-sem }()
			defer func() { _ = recover() }()
			results[idx] = fn(idx)
		}(i)
	}
	wg.Wait()
	return results
}

// cgFetch 统一的上游文本抓取，代理取 settings（与 admin.go 一致）。
func cgFetch(target string, timeoutMS int) string {
	proxy := ""
	if settingsStore != nil {
		proxy = settingsStore.get().BackendProxy
	}
	body, _, err := curlText(target, fetchOptions{
		Timeout: time.Duration(timeoutMS) * time.Millisecond,
		Proxy:   proxy,
	})
	if err != nil {
		log.Printf("[content] 抓取失败 %s: %v", target, err)
		return ""
	}
	if body == "" {
		log.Printf("[content] 抓取回空 %s", target)
	}
	return body
}

// cgSearchItemPlayable 搜索项是否可播：非待上线，且有集数或带可播 badge
// （合集 badge「合集」集数可为 0）。只有 upcoming=false、集数与 badge 都空的
// 裸项不算已证可播，不拿它去清别人的 upcoming。
func cgSearchItemPlayable(item map[string]any) bool {
	if item == nil || cgBool(item["upcoming"]) {
		return false
	}
	if toInt64(item["episodeCount"]) > 0 {
		return true
	}
	badge := asString(item["badge"])
	return badge != "" && badge != "待上线"
}

// cgMergeSearchItem 同 id 多路结果合并：先入项字段为空时用后到项补齐。
// 主结果接口常先给出无封面版，联想/App 补充后到带封面，去重直接丢弃会全是占位图。
// 任一可播则清 upcoming：「待上线」badge 换成可播 badge，不能让待上线占位版
// 把已可播版压住（同剧一路给预约占位、另一路已上线时最常见）。
func cgMergeSearchItem(dst, src map[string]any) {
	if dst == nil || src == nil {
		return
	}
	for _, k := range []string{"cover", "description", "type", "badge", "title"} {
		if asString(dst[k]) == "" && asString(src[k]) != "" {
			dst[k] = src[k]
		}
	}
	if toInt64(dst["episodeCount"]) == 0 && toInt64(src["episodeCount"]) > 0 {
		dst["episodeCount"] = src["episodeCount"]
	}
	if len(asSlice(dst["tags"])) == 0 && len(asSlice(src["tags"])) > 0 {
		dst["tags"] = src["tags"]
	}
	if cgBool(dst["upcoming"]) && cgSearchItemPlayable(src) {
		dst["upcoming"] = false
	}
	if !cgBool(dst["upcoming"]) && asString(dst["badge"]) == "待上线" {
		switch {
		case cgSearchItemPlayable(src) && asString(src["badge"]) != "" && asString(src["badge"]) != "待上线":
			dst["badge"] = src["badge"]
		case toInt64(dst["episodeCount"]) > 0:
			dst["badge"] = fmt.Sprintf("全 %d 集", toInt64(dst["episodeCount"]))
		default:
			dst["badge"] = ""
		}
	}
}

// cgDedupSearchItems 最终结果按标题键去重：同剧同季多 id（待上线占位 id 与
// 上线后新 id 并存）只留一条，可播优先替代 upcoming 并占原位置，
// 被替代/被合并项的字段（封面等）补齐到保留项。不同季、无季号合集版键不同，不误并。
func cgDedupSearchItems(items []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(items))
	index := map[string]int{}
	for _, item := range items {
		if item == nil {
			continue
		}
		title := asString(item["title"])
		if strings.TrimSpace(title) == "" {
			out = append(out, item)
			continue
		}
		key := cgTitleKey(title)
		pos, ok := index[key]
		if !ok {
			index[key] = len(out)
			out = append(out, item)
			continue
		}
		prev := out[pos]
		if cgSearchItemPlayable(item) && !cgSearchItemPlayable(prev) {
			cgMergeSearchItem(item, prev)
			out[pos] = item
		} else {
			cgMergeSearchItem(prev, item)
		}
	}
	return out
}

// cgFillOwnCovers 给无封面项补本剧真实封面（video_detail.series_cover）。
func cgFillOwnCovers(items []map[string]any) {
	var idx []int
	for i, it := range items {
		if asString(it["cover"]) == "" && asString(it["id"]) != "" {
			idx = append(idx, i)
		}
	}
	if len(idx) == 0 {
		return
	}
	covers := cgRunLimited(len(idx), 6, func(k int) string {
		_, meta, err := episodeVids(asString(items[idx[k]]["id"]))
		if err != nil {
			return ""
		}
		return normalizeCover(asString(meta["cover"]))
	})
	for k, i := range idx {
		if covers[k] != "" {
			items[i]["cover"] = covers[k]
		}
	}
}

// cgFillMissingCovers 未上线项上游 video_data 为空、根本不给封面（实测联想行），
// 详情接口也 unavailable 无封面；同系列已上线季有封面，按标题最长公共前缀借一张。
// 只借同系列（公共前缀够长），借不到保持空、客户端显示首字占位，不乱配图。
func cgFillMissingCovers(items []map[string]any) {
	for _, it := range items {
		if asString(it["cover"]) != "" {
			continue
		}
		title := []rune(cgLoose(asString(it["title"])))
		if len(title) < 4 {
			continue
		}
		bestScore := 0
		bestCover := ""
		for _, donor := range items {
			cover := asString(donor["cover"])
			if cover == "" || asString(donor["id"]) == asString(it["id"]) {
				continue
			}
			dt := []rune(cgLoose(asString(donor["title"])))
			n := 0
			for n < len(title) && n < len(dt) && title[n] == dt[n] {
				n++
			}
			// 公共前缀须覆盖较短标题的季名基底，或本身足够长，才算同系列
			base := len([]rune(cgLoose(cgSeasonBase(asString(it["title"])))))
			dbase := len([]rune(cgLoose(cgSeasonBase(asString(donor["title"])))))
			shorter := base
			if dbase < shorter {
				shorter = dbase
			}
			if n < 6 && n < shorter {
				continue
			}
			score := n * 10
			if !cgBool(donor["upcoming"]) {
				score += 5
			}
			if toInt64(donor["episodeCount"]) > 0 {
				score += 3
			}
			if score > bestScore {
				bestScore = score
				bestCover = cover
			}
		}
		if bestCover != "" {
			it["cover"] = bestCover
		}
	}
}

func cgParseRows(body, fallbackTitle string) []map[string]any {
	v, err := cgParseJSON(body)
	if err != nil {
		return nil
	}
	obj := asMap(v)
	if obj == nil {
		return nil
	}
	if success, ok := obj["isSuccess"]; ok && success == false {
		return nil
	}
	rows := asSlice(obj["searchList"])
	if rows == nil {
		rows = asSlice(obj["suggest_list"])
	}
	if rows == nil {
		rows = asSlice(obj["suggestionList"])
	}
	out := []map[string]any{}
	for _, row := range rows {
		if m := asMap(row); m != nil {
			wt := asString(m["word_type"])
			if wt != "" && wt != "short_play_name" && wt != "album" {
				continue
			}
		}
		if item := cgSearchItemFromRow(row, fallbackTitle); item != nil {
			out = append(out, item)
		}
	}
	return out
}

type cgProbe struct {
	Bases   []string
	Queries []string
}

func cgSeriesProbeQueries(items []map[string]any, needle string, sent map[string]bool) cgProbe {
	type group struct {
		base      string
		count     int
		explicit  int
		maxSeason int
		first     int
	}
	groups := map[string]*group{}
	order := []string{}
	for i, item := range items {
		title := asString(item["title"])
		base := cgSeasonBase(title)
		if !strings.Contains(cgLoose(base), needle) {
			continue
		}
		g := groups[base]
		if g == nil {
			g = &group{base: base, first: i}
			groups[base] = g
			order = append(order, base)
		}
		g.count++
		if s := cgSeasonNumber(title); s > 0 {
			g.explicit++
			if s > g.maxSeason {
				g.maxSeason = s
			}
		}
	}
	picked := []*group{}
	for _, key := range order {
		g := groups[key]
		if g.count >= 2 && g.explicit >= 1 {
			picked = append(picked, g)
		}
	}
	sort.SliceStable(picked, func(i, j int) bool {
		if picked[i].count != picked[j].count {
			return picked[i].count > picked[j].count
		}
		return picked[i].first < picked[j].first
	})
	if len(picked) > 4 {
		picked = picked[:4]
	}
	queries := []string{}
	for _, g := range picked {
		for _, t := range cgProbeTiers(g.maxSeason) {
			queries = append(queries, g.base+"第"+cgChineseNumber(t)+"季")
		}
		for _, w := range cgCNSpecial {
			queries = append(queries, g.base+w)
		}
	}
	out := []string{}
	for _, q := range cgUnique(queries) {
		if !sent[q] {
			out = append(out, q)
		}
	}
	bases := []string{}
	for _, g := range picked {
		bases = append(bases, g.base)
	}
	return cgProbe{Bases: bases, Queries: out}
}

// cgSearch 四段式：主查询 -> 联想穷举 -> 按季穷举 -> 结果驱动补探针。
func cgSearch(keyword string, page int) map[string]any {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" {
		return map[string]any{"items": []any{}, "query": "", "base": ""}
	}
	if page < 1 {
		page = 1
	}
	base := cgSeasonBase(keyword)
	needle := cgLoose(base)
	seen := map[string]map[string]any{}
	order := []string{}
	// donors：被 needle 过滤掉的同系列项不进结果，但封面可借给未上线项
	// （搜全名时只有未上线项命中 needle，已上线季全被过滤，donor 池是唯一封面来源）
	donors := []map[string]any{}
	add := func(item map[string]any) {
		if item == nil {
			return
		}
		if asString(item["cover"]) != "" {
			donors = append(donors, item)
		}
		id := asString(item["id"])
		if prev, ok := seen[id]; ok {
			cgMergeSearchItem(prev, item)
			return
		}
		if !strings.Contains(cgLoose(asString(item["title"])), needle) {
			return
		}
		seen[id] = item
		order = append(order, id)
	}
	resultURL := func(q string, p int) string {
		return cgSite + "/api/search/result?query=" + url.QueryEscape(q) +
			"&page=" + strconv.Itoa(p) + "&page_size=20"
	}
	suggestURL := func(q string) string {
		return cgSite + "/incent_resource/suggestion?app_id=8662&query=" + url.QueryEscape(q) + "&count=50"
	}
	// 1) 主查询
	mainBody := cgFetch(resultURL(keyword, page), 10000)
	for _, item := range cgParseRows(mainBody, "") {
		add(item)
	}
	// 2) 联想穷举（全集版常只在这里出现）
	sentSuggest := map[string]bool{}
	queries := cgSuggestionQueries(base)
	for _, q := range queries {
		sentSuggest[q] = true
	}
	for _, body := range cgRunLimited(len(queries), 6, func(i int) string {
		return cgFetch(suggestURL(queries[i]), 8000)
	}) {
		for _, item := range cgParseRows(body, "") {
			add(item)
		}
	}
	// 3) 按季穷举（"第N季"变体才能带出 341 集版）
	variants := cgSeasonVariants(base)
	for _, body := range cgRunLimited(len(variants), 6, func(i int) string {
		return cgFetch(resultURL(variants[i], 1), 8000)
	}) {
		for _, item := range cgParseRows(body, "") {
			add(item)
		}
	}
	// 4) 结果驱动补探针（最多 8 轮）
	for round := 0; round < 8; round++ {
		current := make([]map[string]any, 0, len(order))
		for _, id := range order {
			current = append(current, seen[id])
		}
		probe := cgSeriesProbeQueries(current, needle, sentSuggest)
		if len(probe.Queries) == 0 {
			break
		}
		before := len(seen)
		for _, q := range probe.Queries {
			sentSuggest[q] = true
		}
		bodies := cgRunLimited(len(probe.Queries), 6, func(i int) string {
			return cgFetch(suggestURL(probe.Queries[i]), 8000)
		})
		for _, body := range bodies {
			for _, item := range cgParseRows(body, "") {
				title := asString(item["title"])
				itemBase := cgSeasonBase(title)
				accept := false
				for _, b := range probe.Bases {
					if b == itemBase {
						accept = true
						break
					}
				}
				if !accept {
					for _, b := range probe.Bases {
						lt, lb := cgLoose(title), cgLoose(b)
						if strings.HasPrefix(lt, lb) && len([]rune(lt)) >= len([]rune(lb)) {
							rest := string([]rune(lt)[len([]rune(lb)):])
							if cgBool(item["upcoming"]) || toInt64(item["episodeCount"]) == 0 || cgSpecialRemainder(rest) {
								accept = true
								break
							}
						}
					}
				}
				if accept {
					add(item)
				}
			}
		}
		if len(seen) == before {
			break
		}
	}
	items := []map[string]any{}
	for _, id := range order {
		items = append(items, seen[id])
	}
	// 同剧同季待上线占位 id 与上线后新 id 并存时按标题键去重，可播替代 upcoming。
	items = cgDedupSearchItems(items)
	// 未上线项联想行无封面，但 video_detail 有本剧真实封面：先逐项补本剧封面，
	// 借同系列封面只作拿不到时的兜底，不得张冠李戴。
	cgFillOwnCovers(items)
	cgFillMissingCovers(append(items, donors...))
	return map[string]any{
		"items": items, "query": keyword, "base": base, "page": page,
		"counts": map[string]any{"total": len(items)},
	}
}

// cgSearchSuggest 输入联想：只打 suggestion 单接口，60s 缓存。
func cgSearchSuggest(q string) map[string]any {
	q = strings.TrimSpace(q)
	if q == "" {
		return map[string]any{"items": []any{}}
	}
	cgSuggestCache.mu.Lock()
	if hit, ok := cgSuggestCache.data[q]; ok && nowMs()-hit.At < cgSuggestTTL {
		items := hit.Items
		cgSuggestCache.mu.Unlock()
		return map[string]any{"items": items, "query": q, "cached": true}
	}
	cgSuggestCache.mu.Unlock()

	body := cgFetch(cgSite+"/incent_resource/suggestion?app_id=8662&query="+url.QueryEscape(q)+"&count=8", 6000)
	items := []map[string]any{}
	if body != "" {
		if v, err := cgParseJSON(body); err == nil {
			obj := asMap(v)
			rows := asSlice(obj["suggest_list"])
			if rows == nil {
				rows = asSlice(obj["suggestionList"])
			}
			if rows == nil {
				rows = asSlice(obj["searchList"])
			}
			seen := map[string]bool{}
			for _, row := range rows {
				if m := asMap(row); m != nil {
					wt := asString(m["word_type"])
					if wt != "" && wt != "short_play_name" && wt != "album" {
						continue
					}
				}
				fallback := ""
				if m := asMap(row); m != nil {
					fallback = asString(m["name"])
				}
				item := cgSearchItemFromRow(row, fallback)
				if item == nil || seen[asString(item["id"])] {
					continue
				}
				seen[asString(item["id"])] = true
				items = append(items, map[string]any{
					"id": item["id"], "title": item["title"], "cover": item["cover"],
					"description": item["description"], "badge": item["badge"], "episodeLabel": item["badge"],
					"episodeCount": item["episodeCount"], "tags": item["tags"],
				})
			}
		}
	}
	cgFillMissingCovers(items)
	if len(items) > 8 {
		items = items[:8]
	}
	cgSuggestCache.mu.Lock()
	cgSuggestCache.data[q] = cgSuggestEntry{At: nowMs(), Items: items}
	if len(cgSuggestCache.data) > cgSuggestMax {
		for k := range cgSuggestCache.data {
			delete(cgSuggestCache.data, k)
			break
		}
	}
	cgSuggestCache.mu.Unlock()
	return map[string]any{"items": items, "query": q}
}

/* ---------------- 搜索入口：编号直达 / App 补充 / 5 分钟缓存（对齐 index.js） ---------------- */

var (
	cgReDirectID    = regexp.MustCompile(`^\d{8,20}$`)
	cgReDirectParam = regexp.MustCompile(`[?&](?:series_id|id)=(\d{8,20})`)
	cgReDirectPath  = regexp.MustCompile(`/detail/(\d{8,20})`)
	cgReHTTPURL     = regexp.MustCompile(`(?i)^https?://`)
	cgReHTTPPlain   = regexp.MustCompile(`(?i)^http://`)
)

const (
	cgSearchTTL = 5 * 60 * 1000 // ms：一次搜索后端要打十几次上游，5 分钟内重复直接复用
	cgSearchMax = 60
)

var cgSearchCache = struct {
	mu    sync.Mutex
	data  map[string]cgSearchEntry
	order []string
}{data: map[string]cgSearchEntry{}}

type cgSearchEntry struct {
	At   int64
	Data map[string]any
}

// cgDirectSeriesID 直接贴编号或分享链接：UGC 合集不参与搜索索引，站内搜不到，
// 只能按 series_id 打开。支持纯数字，以及带 series_id=/id= 或 /detail/<id> 的 URL。
func cgDirectSeriesID(q string) string {
	if cgReDirectID.MatchString(q) {
		return q
	}
	if m := cgReDirectParam.FindStringSubmatch(q); m != nil {
		return m[1]
	}
	if m := cgReDirectPath.FindStringSubmatch(q); m != nil {
		return m[1]
	}
	return ""
}

// cgAppSearch App 搜索补充：网页目录只收录站内短剧，UGC 合集与部分新剧只在
// App 的搜索里（经 hongguo-fetch /search）。失败返回空，不拖垮网页结果。
func cgAppSearch(keyword string) []map[string]any {
	u := strings.TrimRight(cfg.HGFetchURL, "/") + "/search?q=" + url.QueryEscape(keyword) + "&page=1"
	fr, err := curlFetch(u, fetchOptions{Timeout: 30 * time.Second, MaxBytes: 4 << 20})
	if err != nil || fr == nil {
		log.Printf("[search] App 搜索兜底失败: %v", err)
		return nil
	}
	v, err := cgParseJSON(string(fr.Body)) // 保 19 位 id 精度
	if err != nil {
		log.Printf("[search] App 搜索兜底失败: %v", err)
		return nil
	}
	out := []map[string]any{}
	for _, raw := range asSlice(asMap(v)["items"]) {
		it := asMap(raw)
		if it != nil && cgReNumericID.MatchString(asString(it["id"])) {
			out = append(out, it)
		}
	}
	return out
}

// cgNormalizeAppCover App 搜索补充项封面字段/形态不一（空、相对 uri、签名 HEIC），
// 统一归一，否则相关作品墙全是首字占位。
func cgNormalizeAppCover(it map[string]any) {
	var covRaw any
	for _, k := range []string{"cover", "series_cover", "cover_url", "thumb_url", "poster", "image", "cover_uri", "thumb_uri"} {
		if v, ok := it[k]; ok && v != nil && asString(v) != "" {
			covRaw = v
			break
		}
		if v, ok := it[k]; ok {
			if _, isMap := v.(map[string]any); isMap {
				covRaw = v
				break
			}
		}
	}
	cov := ""
	if cm := asMap(covRaw); cm != nil {
		cov = asString(cm["url"])
		if cov == "" {
			cov = asString(cm["uri"])
		}
		if cov == "" {
			if ul := asSlice(cm["url_list"]); len(ul) > 0 {
				cov = asString(ul[0])
			}
		}
	} else {
		cov = asString(covRaw)
	}
	cov = strings.TrimSpace(strings.ReplaceAll(cov, `\/`, "/"))
	if cov != "" && !cgReHTTPURL.MatchString(cov) {
		if strings.HasPrefix(cov, "//") {
			cov = "https:" + cov
		} else if strings.Contains(cov, "novel-pic/") {
			cov = "https://p3-novel.byteimg.com/" + strings.TrimLeft(cov, "/")
		}
	}
	it["cover"] = cgReHTTPPlain.ReplaceAllString(cov, "https://")
}

// cgSearchCached 完整搜索：网页目录穷举 + App 补充按 id 去重，5 分钟缓存（上限 60 条 FIFO）。
func cgSearchCached(q string) map[string]any {
	cgSearchCache.mu.Lock()
	if hit, ok := cgSearchCache.data[q]; ok && nowMs()-hit.At < cgSearchTTL {
		data := hit.Data
		cgSearchCache.mu.Unlock()
		return data
	}
	cgSearchCache.mu.Unlock()

	data := cgSearch(q, 1)
	if extra := cgAppSearch(q); len(extra) > 0 {
		items := cgCardSlice(data["items"])
		seen := map[string]map[string]any{}
		for _, it := range items {
			seen[asString(it["id"])] = it
		}
		for _, it := range extra {
			id := asString(it["id"])
			cgNormalizeAppCover(it)
			if prev, ok := seen[id]; ok {
				cgMergeSearchItem(prev, it)
				continue
			}
			seen[id] = it
			items = append(items, it)
		}
		// App 补充项可能与网页待上线占位同剧同季不同 id：再按标题键去重一遍。
		items = cgDedupSearchItems(items)
		cgFillMissingCovers(items)
		data["items"] = items
		data["counts"] = map[string]any{"total": len(items)}
	}
	cgSearchCache.mu.Lock()
	if _, ok := cgSearchCache.data[q]; !ok {
		cgSearchCache.order = append(cgSearchCache.order, q)
	}
	cgSearchCache.data[q] = cgSearchEntry{At: nowMs(), Data: data}
	for len(cgSearchCache.data) > cgSearchMax && len(cgSearchCache.order) > 0 {
		oldest := cgSearchCache.order[0]
		cgSearchCache.order = cgSearchCache.order[1:]
		delete(cgSearchCache.data, oldest)
	}
	cgSearchCache.mu.Unlock()
	return data
}

// ---------------- 业务编排 ----------------

func cgCategory(q cgQuery) (map[string]any, error) {
	if q.Type == "all" && q.Slug == "" {
		return cgMergedCategory(q)
	}
	html := cgFetch(cgCategoryURL(q), 10000)
	if html == "" {
		return nil, errors.New("分类页抓取失败")
	}
	return cgParseCategory(html, q)
}

// cgMergedCategory 「全部」= 短剧 + 漫剧按名次交错合并，两路都挂才报错。
func cgMergedCategory(q cgQuery) (map[string]any, error) {
	var shortRes, comicRes map[string]any
	var shortErr, comicErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		shortRes, shortErr = cgCategory(cgQuery{Type: "short", Slug: q.Slug, Page: q.Page})
	}()
	go func() {
		defer wg.Done()
		comicRes, comicErr = cgCategory(cgQuery{Type: "comic", Slug: q.Slug, Page: q.Page})
	}()
	wg.Wait()
	if shortErr != nil && comicErr != nil {
		return nil, shortErr
	}
	shorts, comics := []map[string]any{}, []map[string]any{}
	if shortRes != nil {
		shorts = cgCardSlice(shortRes["items"])
	}
	if comicRes != nil {
		comics = cgCardSlice(comicRes["items"])
	}
	merged := []map[string]any{}
	seen := map[string]bool{}
	push := func(item map[string]any, kind string) {
		if item == nil {
			return
		}
		id := asString(item["id"])
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		cp := cgCloneMap(item)
		cp["type"] = kind
		merged = append(merged, cp)
	}
	maxLen := len(shorts)
	if len(comics) > maxLen {
		maxLen = len(comics)
	}
	for i := 0; i < maxLen; i++ {
		if i < len(shorts) {
			push(shorts[i], "short")
		}
		if i < len(comics) {
			push(comics[i], "comic")
		}
	}
	var next any
	if (shortRes != nil && shortRes["nextPage"] != nil) || (comicRes != nil && comicRes["nextPage"] != nil) {
		next = q.Page + 1
	}
	total := 0
	if shortRes != nil {
		total += toInt(shortRes["total"])
	}
	if comicRes != nil {
		total += toInt(comicRes["total"])
	}
	return map[string]any{
		"items": merged, "type": "all", "slug": "", "page": q.Page,
		"nextPage": next, "tabs": []any{}, "total": total,
	}, nil
}

func cgHome() (map[string]any, error) {
	var shortRes, comicRes map[string]any
	var shortErr, comicErr error
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		shortRes, shortErr = cgCategory(cgQuery{Type: "short", Page: 1})
	}()
	go func() {
		defer wg.Done()
		comicRes, comicErr = cgCategory(cgQuery{Type: "comic", Page: 1})
	}()
	wg.Wait()
	if shortErr != nil && comicErr != nil {
		return nil, shortErr
	}
	recommend, newest := shortRes, comicRes
	if recommend == nil {
		recommend = newest
	}
	if newest == nil {
		newest = recommend
	}
	items := cgCardSlice(recommend["items"])
	if len(items) == 0 && newest != nil {
		items = cgCardSlice(newest["items"])
	}
	slides := []map[string]any{}
	for i := 0; i < len(items) && i < 5; i++ {
		slides = append(slides, items[i])
	}
	return map[string]any{
		"items": items, "slides": slides,
		"homepageRecommend": cgCardSlice(recommend["items"]),
		"homepageNewest":    cgCardSlice(newest["items"]),
		"recommend":         recommend, "newest": newest,
	}, nil
}

func cgTags() (map[string]any, error) {
	var shortHTML, comicHTML string
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		shortHTML = cgFetch(cgSite+"/category/real-drama", 10000)
	}()
	go func() {
		defer wg.Done()
		comicHTML = cgFetch(cgSite+"/category/comic-drama", 10000)
	}()
	wg.Wait()
	items := []map[string]any{}
	if shortHTML != "" {
		if s, err := cgRouterSection(shortHTML); err == nil {
			items = append(items, cgParseTags(s, "short")...)
		}
	}
	if comicHTML != "" {
		if s, err := cgRouterSection(comicHTML); err == nil {
			items = append(items, cgParseTags(s, "comic")...)
		}
	}
	if len(items) == 0 {
		return nil, errors.New("暂无可用大类")
	}
	return map[string]any{"items": items}, nil
}

// ---------------- 封面代理 ----------------

// cgNormalizeCoverTarget 签名 HEIC 封面换成无签名 JPEG 模板，避免 ffmpeg 依赖。
func cgNormalizeCoverTarget(target string) string {
	m := cgReNovelSign.FindStringSubmatch(target)
	if m == nil {
		m = cgReReadingSignHEIC.FindStringSubmatch(target)
	}
	if m == nil {
		return target
	}
	path := strings.SplitN(m[2], "?", 2)[0]
	path = cgReTplvSuffix.ReplaceAllString(path, "~tplv-shrink:640:0.image")
	return "https://" + m[1] + "-novel.byteimg.com" + path
}

func cgImageContentType(b []byte) (string, bool) {
	if len(b) < 12 {
		return "", false
	}
	if b[0] == 0xff && b[1] == 0xd8 {
		return "image/jpeg", true
	}
	if b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47 {
		return "image/png", true
	}
	if b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 {
		return "image/gif", true
	}
	if string(b[0:4]) == "RIFF" && string(b[8:12]) == "WEBP" {
		return "image/webp", true
	}
	brand := string(b[8:12])
	if cgReAVIFBrand.MatchString(brand) {
		return "image/avif", true
	}
	return "", false
}

func handleCover(c *Ctx) {
	target := strings.TrimSpace(c.query("url"))
	if target == "" {
		jsonErr(c, 400, "缺少封面地址")
		return
	}
	if _, err := assertPublicURL(target); err != nil {
		jsonErr(c, 400, "无效封面地址")
		return
	}
	proxy := ""
	if settingsStore != nil {
		proxy = settingsStore.get().BackendProxy
	}
	headers := map[string]string{
		"User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36",
		"Referer":    cgSite + "/",
		"Accept":     "image/webp,image/jpeg,image/png,image/*,*/*;q=0.8",
	}
	fetch := func(u string) (*fetchResult, error) {
		return curlFetch(u, fetchOptions{
			Headers: headers, Timeout: 12 * time.Second, Proxy: proxy,
			MaxBytes: 12 << 20, Guard: true,
		})
	}
	normalized := cgNormalizeCoverTarget(target)
	res, err := fetch(normalized)
	if (err != nil || res == nil || res.Status < 200 || res.Status >= 300) && normalized != target {
		res, err = fetch(target) // 归一化模板失败时回退原 URL
	}
	if err != nil || res == nil || res.Status < 200 || res.Status >= 300 {
		jsonErr(c, 502, "封面加载失败")
		return
	}
	ct, ok := cgImageContentType(res.Body)
	if !ok {
		jsonErr(c, 502, "图床返回的不是图片")
		return
	}
	c.W.Header().Set("Content-Type", ct)
	c.W.Header().Set("Content-Length", strconv.Itoa(len(res.Body)))
	c.W.Header().Set("Cache-Control", "public, max-age=86400")
	c.W.Header().Set("Access-Control-Allow-Origin", "*")
	c.W.WriteHeader(httpStatusOK)
	_, _ = c.W.Write(res.Body)
}

// ---------------- 剧名反查 series_id ----------------

func cgNormTitle(v string) string {
	return strings.ToLower(cgReNormStrip.ReplaceAllString(v, ""))
}

func cgEpisodeCount(vd map[string]any) int {
	digits := cgReNonDigits.ReplaceAllString(asString(vd["episode_right_text"]), "")
	n := 0
	if digits != "" {
		n, _ = strconv.Atoi(digits)
	}
	if n == 0 {
		n = toInt(vd["episode_cnt"])
	}
	return n
}

func cgCollectSeriesRows(v any, out *[]any) {
	switch x := v.(type) {
	case map[string]any:
		if _, ok := x["series_id"]; ok {
			*out = append(*out, x)
			return
		}
		for _, val := range x {
			cgCollectSeriesRows(val, out)
		}
	case []any:
		for _, val := range x {
			cgCollectSeriesRows(val, out)
		}
	}
}

// cgSeriesResolve 抓搜索页 _ROUTER_DATA，精确匹配优先，否则包含匹配且集数≥期望。
func cgSeriesResolve(title string, want int) map[string]any {
	out := map[string]any{"seriesId": "", "id": "", "title": title, "found": false}
	title = strings.TrimSpace(title)
	if title == "" {
		return out
	}
	html := cgFetch(cgSite+"/search/"+url.PathEscape(title), 12000)
	candidates := []any{}
	if html != "" {
		if data := cgRouterData(html); data != nil {
			loader := asMap(data["loaderData"])
			for _, rawSection := range loader {
				if section := asMap(rawSection); section != nil {
					for _, row := range asSlice(section["searchList"]) {
						candidates = append(candidates, row)
					}
				}
			}
			if len(candidates) == 0 {
				cgCollectSeriesRows(loader, &candidates)
			}
		}
	}
	// 搜索页结构异常时回退到完整目录搜索。
	if len(candidates) == 0 {
		for _, it := range cgCardSlice(cgSearch(title, 1)["items"]) {
			candidates = append(candidates, map[string]any{"video_data": map[string]any{
				"series_id": it["id"], "series_title": it["title"],
				"episode_right_text": it["badge"], "episode_cnt": it["episodeCount"],
			}})
		}
	}
	target := cgNormTitle(title)
	base := cgNormTitle(cgReSeasonTail.ReplaceAllString(title, ""))
	best := ""
	for _, row := range candidates {
		m := asMap(row)
		vd := asMap(m["video_data"])
		if vd == nil {
			vd = m
		}
		sid := asString(vd["series_id"])
		if !cgReNumericID.MatchString(sid) {
			continue
		}
		st := cgNormTitle(asString(vd["series_title"]))
		eps := cgEpisodeCount(vd)
		if st == target {
			out["seriesId"], out["id"], out["found"] = sid, sid, true
			return out
		}
		// 剥掉「第N季」后的基名也参与包含匹配，避免漏掉同剧不同季。
		looseMatch := strings.Contains(st, target) || strings.Contains(target, st) ||
			(base != "" && (strings.Contains(st, base) || strings.Contains(base, st)))
		if best == "" && st != "" && looseMatch && (want == 0 || eps >= want) {
			best = sid
		}
	}
	if best != "" {
		out["seriesId"], out["id"], out["found"] = best, best, true
	}
	return out
}

// ---------------- 路由注册 ----------------

func registerContentRoutes(r *router) {
	r.GET("/api/web/hongguo/home", func(c *Ctx) {
		data, err := cgHome()
		if err != nil {
			jsonOK(c, map[string]any{
				"items": []any{}, "slides": []any{}, "homepageRecommend": []any{},
				"homepageNewest": []any{}, "error": err.Error(),
			})
			return
		}
		jsonOK(c, data)
	})

	r.GET("/api/web/hongguo/search", func(c *Ctx) {
		q := strings.TrimSpace(c.query("q"))
		if q == "" {
			q = strings.TrimSpace(c.query("query"))
		}
		if q == "" {
			jsonOK(c, map[string]any{"items": []any{}})
			return
		}
		// 编号/分享链接直达在长度校验与缓存之前（长链接也认）。
		if direct := cgDirectSeriesID(q); direct != "" {
			jsonOK(c, map[string]any{
				"items": []map[string]any{{
					"id": direct, "title": "剧集 " + direct, "cover": "", "description": "",
					"type": "", "badge": "按编号直达", "episodeCount": 0, "tags": []string{},
				}},
				"query": q, "direct": true,
			})
			return
		}
		if len([]rune(q)) > 80 {
			jsonErr(c, 400, "搜索词过长")
			return
		}
		jsonOK(c, cgSearchCached(q))
	})

	r.GET("/api/web/hongguo/category", func(c *Ctx) {
		q, err := cgNormalizeQuery(c.query("type"), c.query("slug"), c.query("tab"), c.query("page"))
		if err != nil {
			jsonErr(c, 400, err.Error())
			return
		}
		data, err := cgCategory(q)
		if err != nil {
			jsonOK(c, map[string]any{
				"items": []any{}, "type": q.Type, "slug": q.Slug, "page": q.Page,
				"nextPage": nil, "tabs": []any{}, "error": err.Error(),
			})
			return
		}
		jsonOK(c, data)
	})

	r.GET("/api/web/hongguo/tags", func(c *Ctx) {
		data, err := cgTags()
		if err != nil {
			jsonOK(c, map[string]any{"items": []any{}, "error": err.Error()})
			return
		}
		jsonOK(c, data)
	})

	r.GET("/api/web/hongguo/cover", handleCover)

	r.GET("/api/suggest", func(c *Ctx) {
		q := strings.TrimSpace(c.query("q"))
		if q == "" {
			q = strings.TrimSpace(c.query("query"))
		}
		jsonOK(c, cgSearchSuggest(q))
	})

	r.GET("/api/hongguo/series-resolve", func(c *Ctx) {
		title := c.query("title")
		episodes := c.query("episodes")
		jsonOK(c, cgSeriesResolve(title, toInt(episodes)))
	})
}

const httpStatusOK = 200
