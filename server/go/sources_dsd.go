package main

// 帝果（dsd.js，www.dsd.com.se 苹果 CMS 模板站）的 Go 移植。
// 三处与标准苹果 CMS 不一样（逐条对齐 Node 版）：
//  1. 没有真正的详情页，详情和第一集播放页是同一张 /vod/play/id/x/sid/1/nid/1.html；
//  2. 播放页正文由 JS 注入，扫不到分集是常态：按单集正片处理，媒体地址用封面反推；
//  3. 媒体地址要经 /addons/vplayer/?url=<路径> 换签名（aaencode 的 vPath），
//     Referer 也必须换成 /addons/vplayer/，否则分片 403。
// 元数据请求全部走 backendProxy（这站按机房出口 IP 拦截）。

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func dsdSite() string {
	return strings.TrimRight(env("DSD_SITE", "https://www.dsd901.lol"), "/")
}

const dsdUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

var (
	dsdDigitsRE = regexp.MustCompile(`\D`)
	dsdSpaceRE  = regexp.MustCompile(`\s+`)
)

func dsdDigits(v string) string { return dsdDigitsRE.ReplaceAllString(v, "") }

func dsdClean(v string) string {
	return strings.TrimSpace(dsdSpaceRE.ReplaceAllString(v, " "))
}

// 卡片整段文本兜底：切掉播放量、时长、集数标签，别让它们混进剧名
func dsdTidy(raw string) string {
	value := dsdClean(raw)
	if value == "" {
		return ""
	}
	value = regexp.MustCompile(`(?i)^\s*在线播放\s*`).ReplaceAllString(value, "")
	value = regexp.MustCompile(`(?i)\s*第\s*\d+\s*集.*$`).ReplaceAllString(value, "")
	value = regexp.MustCompile(`(?i)\s*[-|_]\s*(高清资源|懂色帝|在线观看|免费观看).*$`).ReplaceAllString(value, "")
	value = regexp.MustCompile(`(?i)\s*\|\s*www\.[^\s|]+.*$`).ReplaceAllString(value, "")
	for i := 0; i < 6; i++ {
		before := value
		value = regexp.MustCompile(`(?i)\s*(更新至|全|共|已完结)\s*\d+\s*集\s*`).ReplaceAllString(value, " ")
		value = regexp.MustCompile(`(?i)\s*\d+(\.\d+)?\s*(万|亿)?\s*次\s*$`).ReplaceAllString(value, "")
		value = regexp.MustCompile(`\s*\d{1,2}:\d{2}(:\d{2})?\s*$`).ReplaceAllString(value, "")
		value = regexp.MustCompile(`(?i)^\s*(\d+(\.\d+)?\s*(万|亿)?\s*次|\d{1,2}:\d{2}(:\d{2})?)\s*`).ReplaceAllString(value, "")
		value = regexp.MustCompile(`^[\\|\s]+`).ReplaceAllString(value, "")
		value = strings.ReplaceAll(value, "\\", " ")
		value = dsdClean(value)
		if value == before {
			break
		}
	}
	return strings.TrimSpace(value)
}

var (
	dsdScriptRE = regexp.MustCompile(`(?is)<script.*?</script>`)
	dsdStyleRE  = regexp.MustCompile(`(?is)<style.*?</style>`)
	dsdTagRE    = regexp.MustCompile(`<[^>]+>`)
)

func dsdText(fragment string) string {
	s := dsdScriptRE.ReplaceAllString(fragment, " ")
	s = dsdStyleRE.ReplaceAllString(s, " ")
	s = dsdTagRE.ReplaceAllString(s, " ")
	return dsdClean(html.UnescapeString(s))
}

var dsdAttrRE = regexp.MustCompile(`([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))`)

func dsdAttrs(source string) map[string]string {
	out := map[string]string{}
	for _, hit := range dsdAttrRE.FindAllStringSubmatch(source, -1) {
		value := hit[3]
		if value == "" {
			value = hit[4]
		}
		if value == "" {
			value = hit[5]
		}
		out[strings.ToLower(hit[1])] = value
	}
	return out
}

func dsdAbsolute(raw, base string) string {
	value := strings.TrimSpace(raw)
	if value == "" || regexp.MustCompile(`(?i)^data:`).MatchString(value) {
		return ""
	}
	if base == "" {
		base = dsdSite() + "/"
	}
	b, err := url.Parse(base)
	if err != nil {
		return ""
	}
	u, err := url.Parse(value)
	if err != nil {
		return ""
	}
	resolved := b.ResolveReference(u)
	if resolved.Scheme != "http" && resolved.Scheme != "https" {
		return ""
	}
	return resolved.String()
}

func dsdBackgroundURL(style string) string {
	hit := regexp.MustCompile(`(?i)url\(\s*["']?([^"')]+)`).FindStringSubmatch(style)
	if hit == nil {
		return ""
	}
	return strings.TrimSpace(hit[1])
}

/* ---------------- 路由：兼容 /index.php、.html、?query 三种写法 ---------------- */

type dsdRoute struct {
	action string
	params map[string]string
}

func (r *dsdRoute) get(key string) string { return r.params[key] }
func (r *dsdRoute) intOf(key string) int {
	n, _ := strconv.Atoi(dsdDigits(r.params[key]))
	return n
}

func dsdRouteOf(reference string) *dsdRoute {
	value := strings.TrimSpace(reference)
	if value == "" {
		return nil
	}
	base, _ := url.Parse(dsdSite() + "/")
	u, err := url.Parse(value)
	if err != nil {
		return nil
	}
	u = base.ResolveReference(u)
	if !regexp.MustCompile(`(?i)^(www\.)?(dsd901\.lol|dsd\.com\.se)$`).MatchString(u.Hostname()) {
		return nil
	}
	path := u.Path
	path = strings.TrimPrefix(path, "/index.php")
	path = strings.TrimRight(path, "/")
	if regexp.MustCompile(`(?i)\.html$`).MatchString(path) {
		path = path[:len(path)-5]
	}
	parts := strings.Split(strings.TrimLeft(path, "/"), "/")
	if len(parts) < 2 || parts[0] != "vod" {
		return nil
	}
	action := parts[1]
	switch action {
	case "play", "detail", "type", "show", "search":
	default:
		return nil
	}
	params := map[string]string{}
	for i := 2; i+1 < len(parts); i += 2 {
		if parts[i] != "" {
			params[parts[i]] = parts[i+1]
		}
	}
	for key, vals := range u.Query() {
		if _, ok := params[key]; !ok && len(vals) > 0 {
			params[key] = vals[0]
		}
	}
	return &dsdRoute{action: action, params: params}
}

/* ---------------- 抓页面 ---------------- */

type dsdPage struct {
	url  string
	html string
}

// Referer 必须带：这站的播放页有防盗链，不带会被对端直接掐断
func dsdFetchPage(path, referer string) (*dsdPage, error) {
	rawURL := path
	if !regexp.MustCompile(`(?i)^https?:`).MatchString(path) {
		if strings.HasPrefix(path, "/") {
			rawURL = dsdSite() + path
		} else {
			rawURL = dsdSite() + "/" + path
		}
	}
	if referer == "" {
		referer = dsdSite() + "/"
	}
	fr, err := srcFetch(rawURL, srcFetchOpts{
		Headers: map[string]string{
			"User-Agent": dsdUA, "Accept": "text/html,application/xhtml+xml",
			"Accept-Language": "zh-CN,zh;q=0.9", "Referer": referer,
		},
		Timeout: 14 * time.Second, MaxBytes: 6 << 20, BackendProxy: true,
	})
	if err != nil {
		return nil, fmt.Errorf("帝果连不上（%s）——这个站会按出口 IP 拦截，服务器访问不了时需要在管理台配好后端代理", err.Error())
	}
	if fr.Status < 200 || fr.Status >= 300 {
		return nil, fmt.Errorf("帝果返回 %d", fr.Status)
	}
	body := string(fr.Body)
	if !regexp.MustCompile(`(?i)<\s*(html|body|div|a)\b`).MatchString(body) {
		return nil, fmt.Errorf("帝果返回的不是页面")
	}
	return &dsdPage{url: rawURL, html: body}, nil
}

type dsdAnchor struct {
	attr  map[string]string
	inner string
}

var dsdAnchorRE = regexp.MustCompile(`(?is)<a\b([^>]*)>(.*?)</a>`)

func dsdAnchors(pageHTML string) []dsdAnchor {
	out := []dsdAnchor{}
	for _, hit := range dsdAnchorRE.FindAllStringSubmatch(pageHTML, -1) {
		out = append(out, dsdAnchor{attr: dsdAttrs(hit[1]), inner: hit[2]})
	}
	return out
}

var dsdTitleNodes = []string{"video-desc", "surface-title", "video-title", "video-name", "title"}

func dsdTextByClass(inner string, names []string) string {
	for _, name := range names {
		pattern := regexp.MustCompile(`(?is)<\w+[^>]*\bclass\s*=\s*["'][^"']*\b` + regexp.QuoteMeta(name) + `\b[^"']*["'][^>]*>(.*?)</\w+>`)
		hit := pattern.FindStringSubmatch(inner)
		if hit == nil {
			continue
		}
		if value := dsdText(hit[1]); value != "" {
			return value
		}
	}
	return ""
}

func dsdCardCover(link dsdAnchor) string {
	if own := dsdBackgroundURL(link.attr["style"]); own != "" {
		return dsdAbsolute(own, "")
	}
	imgRE := regexp.MustCompile(`(?is)<img\b([^>]*)>`)
	for _, hit := range imgRE.FindAllStringSubmatch(link.inner, -1) {
		attrs := dsdAttrs(hit[1])
		for _, key := range []string{"data-src", "data-original", "data-echo", "src"} {
			value := strings.TrimSpace(attrs[key])
			if value == "" || regexp.MustCompile(`(?i)^data:`).MatchString(value) {
				continue
			}
			// 懒加载占位图（logo、lazy.gif）不是封面
			if key == "src" && !strings.Contains(value, "/upload") && !strings.HasPrefix(value, "/video") {
				continue
			}
			return dsdAbsolute(value, "")
		}
	}
	nestedRE := regexp.MustCompile(`(?is)<(div|span|a)\b([^>]*)>`)
	for _, hit := range nestedRE.FindAllStringSubmatch(link.inner, -1) {
		if hitURL := dsdBackgroundURL(dsdAttrs(hit[2])["style"]); hitURL != "" {
			return dsdAbsolute(hitURL, "")
		}
	}
	return ""
}

/*
 * 列表卡片的封面/标题按 id 存着：播放页正文由 JS 注入，服务端 HTML 里常常连
 * og:image 都没有，而封面是唯一能反推媒体地址的线索。
 */
var dsdMemo = struct {
	sync.Mutex
	cover map[string]string
	title map[string]string
	info  map[string]*dsdInfo
}{cover: map[string]string{}, title: map[string]string{}, info: map[string]*dsdInfo{}}

const dsdMemoMax = 300

func dsdMemoSet(m map[string]string, key, value string) {
	if key == "" || value == "" {
		return
	}
	if len(m) >= dsdMemoMax {
		if _, ok := m[key]; !ok {
			for k := range m {
				delete(m, k)
				break
			}
		}
	}
	m[key] = value
}

func dsdRemember(id, title, cover string) {
	if id == "" {
		return
	}
	dsdMemo.Lock()
	dsdMemoSet(dsdMemo.title, id, title)
	dsdMemoSet(dsdMemo.cover, id, cover)
	dsdMemo.Unlock()
}

func dsdMemoGet(m map[string]string, key string) string {
	dsdMemo.Lock()
	defer dsdMemo.Unlock()
	return m[key]
}

/* ---------------- 目录 ---------------- */

func dsdCards(pageHTML, base string) []map[string]any {
	items := []map[string]any{}
	seen := map[string]bool{}
	links := []dsdAnchor{}
	for _, item := range dsdAnchors(pageHTML) {
		if regexp.MustCompile(`video-item|video-surface`).MatchString(strings.ToLower(item.attr["class"])) {
			links = append(links, item)
		}
	}
	if len(links) == 0 {
		links = dsdAnchors(pageHTML)
	}
	for _, link := range links {
		href := dsdAbsolute(link.attr["href"], base)
		route := dsdRouteOf(href)
		if route == nil || (route.action != "play" && route.action != "detail") {
			continue
		}
		id := route.get("id")
		if id == "" || seen[id] {
			continue
		}
		title := dsdTextByClass(link.inner, dsdTitleNodes)
		if title == "" {
			title = dsdClean(link.attr["title"])
		}
		if title == "" {
			if img := regexp.MustCompile(`(?is)<img\b([^>]*)>`).FindStringSubmatch(link.inner); img != nil {
				title = dsdClean(dsdAttrs(img[1])["alt"])
			}
		}
		if title == "" {
			title = dsdTidy(dsdText(link.inner))
		}
		title = regexp.MustCompile(`(?i)^(VIP|会员|独播|新剧)\s*`).ReplaceAllString(dsdTidy(title), "")
		if title == "" || len([]rune(title)) > 80 {
			continue
		}
		seen[id] = true
		label := ""
		if total := regexp.MustCompile(`(?:全|更新至|共|已完结)\s*(\d+)\s*集`).FindStringSubmatch(dsdClean(dsdText(link.inner))); total != nil {
			label = "全 " + total[1] + " 集"
		}
		cover := dsdCardCover(link)
		dsdRemember(id, title, cover)
		status := ""
		if label != "" {
			status = "finished"
		}
		items = append(items, srcCard(id, srcTrunc(title, 200), cover, "", "", label, "短剧", []string{}, status))
	}
	return items
}

func dsdCategoriesOf(pageHTML, base string) []map[string]any {
	list := []map[string]any{{"id": "", "name": "全部"}}
	seen := map[string]bool{"": true}
	for _, anchor := range dsdAnchors(pageHTML) {
		href := dsdAbsolute(anchor.attr["href"], base)
		route := dsdRouteOf(href)
		if route == nil || route.action != "type" {
			continue
		}
		id := route.get("id")
		name := dsdText(anchor.inner)
		if id == "" || name == "" || len([]rune(name)) > 12 || seen[id] {
			continue
		}
		seen[id] = true
		list = append(list, map[string]any{"id": id, "name": name})
		if len(list) >= 24 {
			break
		}
	}
	return list
}

func dsdPageCount(pageHTML, base string) int {
	maxPage := 1
	for _, anchor := range dsdAnchors(pageHTML) {
		href := dsdAbsolute(anchor.attr["href"], base)
		if hit := regexp.MustCompile(`/page/(\d+)`).FindStringSubmatch(href); hit != nil {
			if n, _ := strconv.Atoi(hit[1]); n > maxPage {
				maxPage = n
			}
		}
	}
	return maxPage
}

func dsdCategories() ([]map[string]any, error) {
	return srcCachedCats("dsd:categories", 6*time.Hour, func() ([]map[string]any, error) {
		home, err := dsdFetchPage("/", "")
		if err != nil {
			return nil, err
		}
		list := dsdCategoriesOf(home.html, home.url)
		if len(list) <= 1 {
			return nil, fmt.Errorf("帝果没有返回分类")
		}
		return list, nil
	})
}

func dsdDefaultCategory() (string, error) {
	list, err := dsdCategories()
	if err != nil {
		return "", err
	}
	for _, item := range list {
		if id := srcStr(item["id"]); id != "" {
			return id, nil
		}
	}
	return "", fmt.Errorf("帝果没有返回分类")
}

func dsdLoadList(categoryID string, pageNumber int) (map[string]any, error) {
	data, err := dsdFetchPage(fmt.Sprintf("/index.php/vod/type/id/%s/page/%d.html", categoryID, pageNumber), "")
	if err != nil {
		return nil, err
	}
	items := dsdCards(data.html, data.url)
	if len(items) == 0 && pageNumber == 1 {
		return nil, fmt.Errorf("帝果目录没有解析到内容")
	}
	total := dsdPageCount(data.html, data.url)
	return map[string]any{"items": items, "nextPage": srcNextPage(pageNumber < total, pageNumber)}, nil
}

func dsdHome() (map[string]any, error) {
	categoryID, err := dsdDefaultCategory()
	if err != nil {
		return nil, err
	}
	first, err := dsdLoadList(categoryID, 1)
	if err != nil {
		return nil, err
	}
	items := first["items"].([]map[string]any)
	recommend := items
	if len(recommend) > 6 {
		recommend = recommend[:6]
	}
	newestTop := []map[string]any{}
	if len(items) > 6 {
		newestTop = items[6:]
		if len(newestTop) > 6 {
			newestTop = newestTop[:6]
		}
	}
	payload := srcHomePayload(items, recommend, newestTop, first["nextPage"], first["nextPage"])
	payload["recommend"] = map[string]any{"items": srcCardsJSON(items), "nextPage": first["nextPage"]}
	payload["newest"] = map[string]any{"items": srcCardsJSON(newestTop), "nextPage": first["nextPage"]}
	return payload, nil
}

func dsdCategory(slug string, pageNumber int) (map[string]any, error) {
	list, err := dsdCategories()
	if err != nil {
		return nil, err
	}
	id := ""
	for _, item := range list {
		if srcStr(item["id"]) != "" && srcStr(item["id"]) == slug {
			id = slug
		}
	}
	if id == "" {
		if id, err = dsdDefaultCategory(); err != nil {
			return nil, err
		}
	}
	if pageNumber < 1 {
		pageNumber = 1
	}
	return dsdLoadList(id, pageNumber)
}

func dsdSearch(keyword string, pageNumber int) (map[string]any, error) {
	word := strings.TrimSpace(keyword)
	if word == "" {
		return map[string]any{"items": []map[string]any{}, "nextPage": nil}, nil
	}
	data, err := dsdFetchPage(fmt.Sprintf("/index.php/vod/search.html?wd=%s&page=%d", url.QueryEscape(word), pageNumber), "")
	if err != nil {
		return nil, err
	}
	items := dsdCards(data.html, data.url)
	if len(items) == 0 {
		// 部分模板的搜索结果不带 video-item 类名，退化成正则扫链接
		seen := map[string]bool{}
		for _, anchor := range dsdAnchors(data.html) {
			href := dsdAbsolute(anchor.attr["href"], data.url)
			route := dsdRouteOf(href)
			if route == nil || (route.action != "detail" && route.action != "play") {
				continue
			}
			id := route.get("id")
			if id == "" || seen[id] {
				continue
			}
			title := dsdTidy(dsdText(anchor.inner))
			if title == "" || len([]rune(title)) > 60 {
				continue
			}
			seen[id] = true
			items = append(items, srcCard(id, title, "", "", "", "", "短剧", []string{}, ""))
		}
	}
	total := dsdPageCount(data.html, data.url)
	return map[string]any{"items": srcCardsJSON(items), "nextPage": srcNextPage(pageNumber < total, pageNumber)}, nil
}

/* ---------------- 播放器参数 ---------------- */

// 括号配对要自己数，正则会被嵌套对象截断
func dsdObjectAt(source string, start int) string {
	depth := 0
	inString := false
	escaped := false
	for i := start; i < len(source); i++ {
		char := source[i]
		if inString {
			switch {
			case escaped:
				escaped = false
			case char == '\\':
				escaped = true
			case char == '"':
				inString = false
			}
			continue
		}
		switch char {
		case '"':
			inString = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return source[start : i+1]
			}
		}
	}
	return ""
}

// 这站还有 player_bbb 之类，取第一个 id+url 齐的
func dsdPlayer(pageHTML string) map[string]any {
	scripts := []string{}
	innerRE := regexp.MustCompile(`(?is)<script\b[^>]*>(.*?)</script>`)
	for _, hit := range innerRE.FindAllStringSubmatch(pageHTML, -1) {
		scripts = append(scripts, hit[1])
	}
	if len(scripts) == 0 {
		scripts = append(scripts, pageHTML)
	}
	assignRE := regexp.MustCompile(`\bplayer_[A-Za-z0-9_]+\s*=\s*`)
	for _, body := range scripts {
		if !strings.Contains(body, "player_") {
			continue
		}
		for _, loc := range assignRE.FindAllStringIndex(body, -1) {
			brace := strings.Index(body[loc[1]:], "{")
			if brace < 0 {
				break
			}
			jsonText := dsdObjectAt(body, loc[1]+brace)
			if jsonText == "" {
				continue
			}
			var candidate map[string]any
			if json.Unmarshal([]byte(strings.ReplaceAll(jsonText, `\'`, "'")), &candidate) != nil {
				continue
			}
			if candidate != nil && candidate["id"] != nil && candidate["url"] != nil {
				return candidate
			}
		}
	}
	return nil
}

func dsdPlayPath(key string, sid, nid int) string {
	return fmt.Sprintf("%s/index.php/vod/play/id/%s/sid/%d/nid/%d.html", dsdSite(), key, sid, nid)
}

// 封面反推媒体地址：/video1/<组>/<番号>/1.jpg → /video1/<组>/<番号>/1000k/index.m3u8
func dsdMediaFromCover(cover string) string {
	if cover == "" {
		return ""
	}
	u, err := url.Parse(cover)
	if err != nil {
		return ""
	}
	if !regexp.MustCompile(`(?i)^/video\d*/.*/1\.(jpg|jpeg|png|webp)$`).MatchString(u.Path) {
		return ""
	}
	dir := u.Path[:strings.LastIndex(u.Path, "/")]
	return u.Scheme + "://" + u.Host + dir + "/1000k/index.m3u8"
}

// 整页兜底：JS 里只要拼过 m3u8，正则就能捞出来
func dsdMediaInPage(pageHTML, base string) string {
	if pageHTML == "" {
		return ""
	}
	source := strings.ReplaceAll(pageHTML, `\/`, "/")
	pattern := regexp.MustCompile("(?i)https?://[^\"'\\s<>()\\\\]+\\.m3u8[^\"'\\s<>()\\\\]*")
	for _, hit := range pattern.FindAllString(source, -1) {
		value := dsdAbsolute(hit, base)
		if regexp.MustCompile(`(?i)^https?://.*\.m3u8(\?.*)?$`).MatchString(value) {
			return value
		}
	}
	return ""
}

/* ---------------- vplayer 签名（aaencode） ---------------- */

func dsdMediaPath(address string) string {
	u, err := url.Parse(address)
	if err != nil {
		return address
	}
	if u.RawQuery != "" {
		return u.Path + "?" + u.RawQuery
	}
	return u.Path
}

var (
	dsdAAHead  = regexp.MustCompile(`\(ﾟДﾟ\)\s*\['_'\]\s*\(\s*\(ﾟДﾟ\)\s*\['_'\]`)
	dsdAATail  = regexp.MustCompile(`\+\s*\(ﾟДﾟ\)\s*\[\s*ﾟoﾟ\s*\]`)
	dsdAASplit = regexp.MustCompile(`\(ﾟДﾟ\)\s*\[\s*ﾟεﾟ\s*\]\+`)
)

type dsdAAParser struct {
	source string
	i      int
}

func (p *dsdAAParser) skipSpace() {
	for p.i < len(p.source) && (p.source[p.i] == ' ' || p.source[p.i] == '\t' || p.source[p.i] == '\n' || p.source[p.i] == '\r') {
		p.i++
	}
}

func (p *dsdAAParser) factor() (int, error) {
	p.skipSpace()
	if p.i >= len(p.source) {
		return 0, fmt.Errorf("eof")
	}
	char := p.source[p.i]
	if char == '(' {
		p.i++
		value, err := p.expr()
		if err != nil {
			return 0, err
		}
		p.skipSpace()
		if p.i >= len(p.source) || p.source[p.i] != ')' {
			return 0, fmt.Errorf(")")
		}
		p.i++
		return value, nil
	}
	if char == '-' {
		p.i++
		value, err := p.factor()
		return -value, err
	}
	if char < '0' || char > '9' {
		return 0, fmt.Errorf("digit")
	}
	start := p.i
	for p.i < len(p.source) && p.source[p.i] >= '0' && p.source[p.i] <= '9' {
		p.i++
	}
	return strconv.Atoi(p.source[start:p.i])
}

func (p *dsdAAParser) term() (int, error) {
	value, err := p.factor()
	if err != nil {
		return 0, err
	}
	for {
		p.skipSpace()
		if p.i >= len(p.source) {
			return value, nil
		}
		op := p.source[p.i]
		if op != '*' && op != '/' && op != '%' {
			return value, nil
		}
		p.i++
		right, err := p.factor()
		if err != nil {
			return 0, err
		}
		if right == 0 && op != '*' {
			return 0, fmt.Errorf("div0")
		}
		switch op {
		case '*':
			value *= right
		case '/':
			value /= right
		case '%':
			value %= right
		}
	}
}

func (p *dsdAAParser) expr() (int, error) {
	value, err := p.term()
	if err != nil {
		return 0, err
	}
	for {
		p.skipSpace()
		if p.i >= len(p.source) {
			return value, nil
		}
		op := p.source[p.i]
		if op != '+' && op != '-' {
			return value, nil
		}
		p.i++
		right, err := p.term()
		if err != nil {
			return 0, err
		}
		if op == '+' {
			value += right
		} else {
			value -= right
		}
	}
}

func dsdEvalInt(source string) (int, bool) {
	p := &dsdAAParser{source: source}
	value, err := p.expr()
	if err != nil {
		return 0, false
	}
	p.skipSpace()
	if p.i != len(p.source) {
		return 0, false
	}
	return value, true
}

func dsdSplitTop(value string) []string {
	parts := []string{}
	depth := 0
	start := 0
	for i := 0; i < len(value); i++ {
		switch value[i] {
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case '+':
			if depth == 0 {
				if part := strings.TrimSpace(value[start:i]); part != "" {
					parts = append(parts, part)
				}
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(value[start:]); tail != "" {
		parts = append(parts, tail)
	}
	return parts
}

func dsdAADigit(part string) (string, bool) {
	value := strings.TrimSpace(part)
	if value == "" {
		return "", false
	}
	if strings.Contains(value, "(oﾟｰﾟo)") {
		return "u", true
	}
	if strings.Contains(value, "(ﾟДﾟ).ﾟΘﾟﾉ") {
		return "b", true
	}
	value = strings.ReplaceAll(value, "(c^_^o)", "0")
	value = strings.ReplaceAll(value, "(ﾟΘﾟ)", "1")
	value = strings.ReplaceAll(value, "(o^_^o)", "3")
	value = strings.ReplaceAll(value, "(ﾟｰﾟ)", "4")
	number, ok := dsdEvalInt(value)
	if !ok {
		return "", false
	}
	return strconv.Itoa(number), true
}

func dsdAADecode(raw string) string {
	head := dsdAAHead.FindStringIndex(raw)
	if head == nil {
		return ""
	}
	body := raw[head[0]:]
	end := -1
	for _, loc := range dsdAATail.FindAllStringIndex(body, -1) {
		end = loc[0]
	}
	if end < 0 {
		return ""
	}
	tokens := dsdAASplit.Split(body[:end], -1)
	var decoded strings.Builder
	for i := 1; i < len(tokens); i++ {
		value := ""
		for _, part := range dsdSplitTop(tokens[i]) {
			digit, ok := dsdAADigit(part)
			if !ok {
				return ""
			}
			value += digit
		}
		if strings.HasPrefix(value, "u") && len(value) == 5 {
			if code, err := strconv.ParseInt(value[1:], 16, 32); err == nil {
				decoded.WriteRune(rune(code))
			}
		} else if regexp.MustCompile(`^[0-7]+$`).MatchString(value) {
			if code, err := strconv.ParseInt(value, 8, 32); err == nil {
				decoded.WriteRune(rune(code))
			}
		}
		if decoded.Len() > 65536 {
			return ""
		}
	}
	return decoded.String()
}

// vplayer 返回一段 aaencode 混淆脚本，里面 var vPath = "…" 才是签名后的路径
func dsdSignedPath(body string) string {
	innerRE := regexp.MustCompile(`(?is)<script\b[^>]*>(.*?)</script>`)
	for _, hit := range innerRE.FindAllStringSubmatch(body, -1) {
		block := hit[1]
		if !strings.Contains(block, "(ﾟДﾟ)") {
			continue
		}
		decoded := dsdAADecode(block)
		if decoded == "" {
			continue
		}
		if path := regexp.MustCompile(`\bvar\s+vPath\s*=\s*["']([^"']+)["']`).FindStringSubmatch(decoded); path != nil {
			return strings.TrimSpace(path[1])
		}
	}
	return ""
}

func dsdSign(address, pageURL string) string {
	if strings.Contains(address, "sign=") {
		return address
	}
	endpoint := dsdSite() + "/addons/vplayer/?url=" + url.QueryEscape(dsdMediaPath(address)) + "&jump="
	fr, err := srcFetch(endpoint, srcFetchOpts{
		Headers: map[string]string{
			"User-Agent": dsdUA, "Referer": pageURL, "Accept": "text/html,application/xhtml+xml",
		},
		Timeout: 10 * time.Second, MaxBytes: 2 << 20, BackendProxy: true,
	})
	if err != nil || fr.Status < 200 || fr.Status >= 300 {
		return address
	}
	signed := dsdSignedPath(string(fr.Body))
	if signed == "" {
		return address
	}
	resolved := dsdAbsolute(signed, dsdSite()+"/addons/vplayer/")
	if regexp.MustCompile(`(?i)^https?://.*\.(m3u8|mp4)(\?.*)?$`).MatchString(resolved) {
		return resolved
	}
	return address
}

/* ---------------- 详情 / 分集 ---------------- */

type dsdInfo struct {
	title    string
	cover    string
	sid      int
	episodes []srcEpisode
}

func dsdRememberInfo(key string, info *dsdInfo) {
	dsdMemo.Lock()
	if len(dsdMemo.info) >= 120 {
		if _, ok := dsdMemo.info[key]; !ok {
			for k := range dsdMemo.info {
				delete(dsdMemo.info, k)
				break
			}
		}
	}
	dsdMemo.info[key] = info
	dsdMemo.Unlock()
}

func dsdMeta(pageHTML, name string) string {
	pattern := regexp.MustCompile(`(?is)<meta[^>]+(?:property|name)\s*=\s*["']` + regexp.QuoteMeta(name) + `["'][^>]*content\s*=\s*["']([^"']*)["']`)
	reversed := regexp.MustCompile(`(?is)<meta[^>]+content\s*=\s*["']([^"']*)["'][^>]*(?:property|name)\s*=\s*["']` + regexp.QuoteMeta(name) + `["']`)
	hit := pattern.FindStringSubmatch(pageHTML)
	if hit == nil {
		hit = reversed.FindStringSubmatch(pageHTML)
	}
	if hit == nil {
		return ""
	}
	return dsdClean(dsdText(hit[1]))
}

func dsdCoverOf(pageHTML string) string {
	// 无 player 的新剧播放页：正片封面在背景图 /video1/…/1.jpg，首个 <img> 是站点 logo，
	// 拿 logo 当封面既错图又断了封面反推播放地址。先找 /video 封面。
	if hit := regexp.MustCompile(`(?i)/video\d*/[^"'\s)]+/1\.(?:jpg|jpeg|png|webp)`).FindString(pageHTML); hit != "" {
		return dsdAbsolute(hit, "")
	}
	imgRE := regexp.MustCompile(`(?is)<img\b([^>]*)>`)
	for _, hit := range imgRE.FindAllStringSubmatch(pageHTML, -1) {
		attrs := dsdAttrs(hit[1])
		for _, key := range []string{"data-src", "data-original", "data-echo", "src"} {
			value := strings.TrimSpace(attrs[key])
			if value == "" || regexp.MustCompile(`(?i)^data:`).MatchString(value) {
				continue
			}
			if key == "src" && !strings.Contains(value, "/upload") && !strings.HasPrefix(value, "/video") {
				continue
			}
			return dsdAbsolute(value, "")
		}
	}
	styleRE := regexp.MustCompile(`(?is)style\s*=\s*("([^"]*)"|'([^']*)')`)
	for _, hit := range styleRE.FindAllStringSubmatch(pageHTML, -1) {
		value := hit[2]
		if value == "" {
			value = hit[3]
		}
		if found := dsdBackgroundURL(value); found != "" {
			return dsdAbsolute(found, "")
		}
	}
	return ""
}

// 苹果 CMS 的分集清单：`第01集$地址#第02集$地址`，多线路用 $$$ 分隔，取第一条
func dsdEpisodesFromVodURL(vod map[string]any) []srcEpisode {
	raw := srcStr(vod["vod_play_url"])
	if raw == "" {
		return nil
	}
	first := strings.Split(raw, "$$$")[0]
	episodes := []srcEpisode{}
	for i, part := range strings.Split(first, "#") {
		name, mediaURL := "", part
		if at := strings.Index(part, "$"); at >= 0 {
			name = part[:at]
			mediaURL = part[at+1:]
		}
		if !regexp.MustCompile(`(?i)^https?://`).MatchString(mediaURL) {
			continue
		}
		title := dsdClean(name)
		if title == "" {
			title = fmt.Sprintf("第 %d 集", i+1)
		}
		episodes = append(episodes, srcEpisode{
			Number: i + 1, Sid: 1, Title: srcTrunc(title, 60), Direct: mediaURL, URL: mediaURL,
		})
	}
	return episodes
}

func dsdParseDetail(key string, data *dsdPage, playerObj map[string]any) (*srcDetail, error) {
	pageHTML := data.html
	var vod map[string]any
	if playerObj != nil {
		vod = asMap(playerObj["vod_data"])
	}
	title := ""
	if vod != nil {
		title = dsdClean(srcStr(vod["vod_name"]))
	}
	if title == "" {
		heading := regexp.MustCompile(`(?is)<div[^>]*class\s*=\s*["'][^"']*video-info[^"']*["'][^>]*>.*?<h1\b[^>]*>(.*?)</h1>`).FindStringSubmatch(pageHTML)
		if heading == nil {
			heading = regexp.MustCompile(`(?is)<h1\b[^>]*>(.*?)</h1>`).FindStringSubmatch(pageHTML)
		}
		if heading != nil {
			title = dsdClean(dsdText(heading[1]))
		}
	}
	if title == "" {
		title = dsdMeta(pageHTML, "og:title")
	}
	if title == "" {
		if docTitle := regexp.MustCompile(`(?is)<title\b[^>]*>(.*?)</title>`).FindStringSubmatch(pageHTML); docTitle != nil {
			title = dsdClean(dsdText(docTitle[1]))
		}
	}
	if title == "" {
		title = dsdMemoGet(dsdMemo.title, key)
	}
	title = dsdTidy(title)

	cover := ""
	if playerObj != nil {
		cover = strings.TrimSpace(srcStr(playerObj["poster"]))
	}
	if cover == "" {
		cover = dsdMeta(pageHTML, "og:image")
	}
	if cover == "" {
		cover = dsdCoverOf(pageHTML)
	}
	// 列表上的封面才是能反推播放地址的图，详情页 og:image 只用来兜底
	if cachedCover := dsdMemoGet(dsdMemo.cover, key); cachedCover != "" && (cover == "" || !strings.Contains(cover, "/video")) {
		cover = cachedCover
	}
	cover = dsdAbsolute(cover, data.url)

	// 分集：播放页里所有 /vod/play/id/{key}/sid/../nid/.. 链接；多线路只留集数最多的那条
	byLine := map[int]map[int]string{}
	labels := map[int]map[int]string{}
	for _, anchor := range dsdAnchors(pageHTML) {
		href := dsdAbsolute(anchor.attr["href"], data.url)
		route := dsdRouteOf(href)
		if route == nil || route.action != "play" || dsdDigits(route.get("id")) != key {
			continue
		}
		sid, nid := route.intOf("sid"), route.intOf("nid")
		if sid <= 0 || nid <= 0 {
			continue
		}
		if byLine[sid] == nil {
			byLine[sid] = map[int]string{}
			labels[sid] = map[int]string{}
		}
		if _, ok := byLine[sid][nid]; !ok {
			byLine[sid][nid] = href
			labels[sid][nid] = dsdClean(dsdText(anchor.inner))
		}
	}
	bestSid, bestCount := 0, 0
	for sid, line := range byLine {
		if len(line) > bestCount {
			bestCount = len(line)
			bestSid = sid
		}
	}

	description := ""
	if vod != nil {
		description = dsdClean(srcStr(vod["vod_blurb"]))
	}
	if description == "" {
		description = dsdMeta(pageHTML, "og:description")
	}
	displayTitle := srcTrunc(title, 200)
	if displayTitle == "" {
		displayTitle = "帝果 " + key
	}

	// 没有播放链接时看 vod_play_url 分集清单；都没有就按单集正片处理
	if bestSid == 0 {
		if directEpisodes := dsdEpisodesFromVodURL(vod); len(directEpisodes) > 0 {
			dsdRememberInfo(key, &dsdInfo{title: displayTitle, cover: cover, sid: 1, episodes: directEpisodes})
			return &srcDetail{
				ID: key, Title: displayTitle, Cover: cover, Description: description,
				Tags: []string{}, EpisodeLabel: fmt.Sprintf("共 %d 集", len(directEpisodes)),
				Episodes: directEpisodes,
			}, nil
		}
		sid, nid := 1, 1
		if playerObj != nil {
			if n := int(srcNum(playerObj["sid"])); n > 1 {
				sid = n
			}
			if n := int(srcNum(playerObj["nid"])); n > 1 {
				nid = n
			}
		}
		bestSid = sid
		byLine[sid] = map[int]string{nid: data.url}
		labels[sid] = map[int]string{nid: ""}
		bestCount = 1
	}

	line := byLine[bestSid]
	nids := make([]int, 0, len(line))
	for nid := range line {
		nids = append(nids, nid)
	}
	sort.Ints(nids)
	episodes := []srcEpisode{}
	for _, nid := range nids {
		label := labels[bestSid][nid]
		if label == "" {
			if len(line) == 1 {
				label = "正片"
			} else {
				label = fmt.Sprintf("第 %d 集", nid)
			}
		}
		episodes = append(episodes, srcEpisode{
			Number: nid, Sid: bestSid, Title: srcTrunc(label, 60),
			URL: dsdPlayPath(key, bestSid, nid),
		})
	}
	if len(episodes) == 0 || bestCount == 0 {
		return nil, fmt.Errorf("帝果详情页没有解析到分集")
	}
	dsdRememberInfo(key, &dsdInfo{title: displayTitle, cover: cover, sid: bestSid, episodes: episodes})
	return &srcDetail{
		ID: key, Title: displayTitle, Cover: cover, Description: description,
		Tags: []string{}, EpisodeLabel: fmt.Sprintf("共 %d 集", len(episodes)),
		Episodes: episodes,
	}, nil
}

func dsdDetail(id string) (*srcDetail, error) {
	key := dsdDigits(id)
	if key == "" {
		return nil, fmt.Errorf("无效剧集")
	}
	return srcCachedDetail("dsd:detail-cache:"+key, 10*time.Minute, func() (*srcDetail, error) {
		// 这个站的「详情页」就是第一集播放页；sid 实际可能不是 1，从页面里拿
		var data *dsdPage
		var playerObj map[string]any
		var failure error
		if page, err := dsdFetchPage(dsdPlayPath(key, 1, 1), ""); err == nil {
			data = page
			playerObj = dsdPlayer(page.html)
		} else {
			failure = err
		}
		if playerObj != nil && dsdDigits(srcStr(playerObj["id"])) != key {
			playerObj = nil
		}
		if data == nil || playerObj == nil {
			fallback, err := dsdFetchPage("/index.php/vod/detail/id/"+key+".html", "")
			if err != nil {
				if data == nil {
					if failure != nil {
						return nil, failure
					}
					return nil, err
				}
			} else {
				fallbackPlayer := dsdPlayer(fallback.html)
				if playerObj == nil || (fallbackPlayer != nil && dsdDigits(srcStr(fallbackPlayer["id"])) == key) {
					data = fallback
					if fallbackPlayer != nil {
						playerObj = fallbackPlayer
					}
				}
			}
		}
		if data == nil {
			return nil, fmt.Errorf("帝果没有返回剧集页面")
		}
		return dsdParseDetail(key, data, playerObj)
	})
}

// 解析结果按「剧 + 集」缓存一分钟：一次解析 = 播放页 + vplayer 签名两次出境请求
func dsdEpisode(id string, number int) (*srcPlay, error) {
	key := dsdDigits(id)
	if key == "" {
		return nil, fmt.Errorf("无效剧集")
	}
	wanted := number
	if wanted < 1 {
		wanted = 1
	}
	v, err := srcCached(fmt.Sprintf("dsd:episode:%s:%d", key, wanted), time.Minute, func() (any, error) {
		return dsdResolveEpisode(key, wanted)
	})
	if err != nil {
		return nil, err
	}
	play, _ := v.(*srcPlay)
	return play, nil
}

func dsdResolveEpisode(key string, wanted int) (*srcPlay, error) {
	info, err := dsdDetail(key)
	if err != nil {
		return nil, err
	}
	var hit *srcEpisode
	for i := range info.Episodes {
		if info.Episodes[i].Number == wanted {
			hit = &info.Episodes[i]
		}
	}
	if hit == nil && len(info.Episodes) > 0 {
		hit = &info.Episodes[0]
	}
	if hit == nil {
		return nil, fmt.Errorf("这一集不存在")
	}
	pageURL := dsdPlayPath(key, hit.Sid, hit.Number)

	var data *dsdPage
	var failure error
	if hit.Direct == "" {
		page, err := dsdFetchPage(pageURL, "")
		if err != nil {
			failure = err // 播放页被防盗链掐断也要能播：下面还有封面反推
		} else {
			data = page
		}
	}
	var rawPlayer map[string]any
	if data != nil {
		rawPlayer = dsdPlayer(data.html)
	}
	playerObj := rawPlayer
	if playerObj != nil && dsdDigits(srcStr(playerObj["id"])) != key {
		playerObj = nil
	}
	if playerObj != nil && srcNum(playerObj["trysee"]) > 0 {
		return nil, fmt.Errorf("帝果这一集只能试看，暂未取得正片地址")
	}

	media := hit.Direct
	if media == "" && playerObj != nil {
		media = strings.TrimSpace(srcStr(playerObj["url"]))
		encrypt := srcStr(playerObj["encrypt"])
		if encrypt == "" {
			encrypt = "0"
		}
		switch encrypt {
		case "1":
			if decoded, err := url.QueryUnescape(media); err == nil {
				media = decoded
			}
		case "2":
			raw, err := base64.StdEncoding.DecodeString(media)
			if err != nil {
				return nil, fmt.Errorf("帝果播放地址编码无效")
			}
			decoded, err := url.QueryUnescape(string(raw))
			if err != nil {
				return nil, fmt.Errorf("帝果播放地址编码无效")
			}
			media = decoded
		}
		media = dsdAbsolute(media, pageURL)
	}

	dsdMemo.Lock()
	memory := dsdMemo.info[key]
	dsdMemo.Unlock()
	if media == "" && memory != nil {
		media = dsdMediaFromCover(memory.cover)
	}
	if media == "" {
		media = dsdMediaFromCover(dsdMemoGet(dsdMemo.cover, key))
	}
	if media == "" && data != nil && rawPlayer != nil {
		if listed := dsdEpisodesFromVodURL(asMap(rawPlayer["vod_data"])); len(listed) > 0 {
			idx := wanted - 1
			if idx >= len(listed) {
				idx = len(listed) - 1
			}
			if idx < 0 {
				idx = 0
			}
			media = listed[idx].Direct
		}
	}
	if media == "" && data != nil {
		cover := dsdAbsolute(dsdMeta(data.html, "og:image"), data.url)
		if cover == "" {
			cover = dsdCoverOf(data.html)
		}
		media = dsdMediaFromCover(cover)
	}
	if media == "" && data != nil {
		media = dsdMediaInPage(data.html, pageURL)
	}
	if media == "" {
		if failure != nil {
			return nil, failure
		}
		cover := ""
		if memory != nil {
			cover = memory.cover
		}
		return nil, fmt.Errorf("帝果没有解析到播放地址（封面 %s）", dsdBrief(cover))
	}
	if !regexp.MustCompile(`(?i)^https?://.*\.(m3u8|mp4)(\?.*)?$`).MatchString(media) {
		return nil, fmt.Errorf("帝果这一集不是可直接播放的媒体")
	}

	referer := dsdSite() + "/"
	if signed := dsdSign(media, pageURL); signed != media {
		media = signed
		referer = dsdSite() + "/addons/vplayer/"
	} else if regexp.MustCompile(`(?i)/addons/vplayer/`).MatchString(media) {
		referer = dsdSite() + "/addons/vplayer/"
	}

	title, cover := info.Title, info.Cover
	if memory != nil {
		if memory.title != "" {
			title = memory.title
		}
		if memory.cover != "" {
			cover = memory.cover
		}
	}
	return &srcPlay{URL: media, Referer: referer, Title: title, Cover: cover}, nil
}

func dsdBrief(value string) string {
	if value == "" {
		return "无"
	}
	trimmed := regexp.MustCompile(`(?i)^https?://[^/]+`).ReplaceAllString(value, "")
	if len([]rune(trimmed)) > 46 {
		runes := []rune(trimmed)
		return "…" + string(runes[len(runes)-46:])
	}
	return trimmed
}

func dsdProvider() *srcProvider {
	return &srcProvider{
		id: "dsd", name: "帝果", description: "帝果剧库 · 分类齐全", content: "短剧",
		coverDirect:    true, // 封面 CDN 只认住宅/手机出口
		mediaProxy:     true, // 媒体服务器对机房出口回 403，取流走管理台代理
		noDirect:       true,
		noDirectReason: "帝果要求 Referer 防盗链且媒体域无 CORS 头，浏览器直连带不上，已自动改由后端转发",
		categories:     dsdCategories,
		home:           dsdHome,
		category:       dsdCategory,
		search:         dsdSearch,
		detail:         dsdDetail,
		episode:        dsdEpisode,
	}
}
