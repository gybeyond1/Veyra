package main

// 私密模式多源网关：Node 版 server/sources/ 的 Go 移植。
// 五源（顺序即客户端切源弹窗顺序）：剧果 / 禁果短剧 / 黄果旧版 / 黄果 AI / 帝果。
// 输出结构沿用 Node 版字段（featured / items / homepageRecommend / homepageNewest /
// recommend / newest / episodes[].number|url），前端数据层不用改。
// 封面（/api/sources/:source/cover）与媒体代理（stream / play.m3u8）在 proxy_routes.go，
// episode 下发的播放地址是那边绑账号、10 分钟过期的密封令牌（issueSourceToken）。

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const srcUA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36"

type srcEpisode struct {
	Number    int
	EpisodeID string
	Title     string
	URL       string // 详情里给客户端的页面地址
	Direct    string // 帝果 vod_play_url 直链（服务端自用）
	Sid       int
	VideoURL  string // 黄果旧版章节 videoUrl（服务端自用）
}

type srcDetail struct {
	ID           string
	Title        string
	Cover        string
	Description  string
	Score        string
	Tags         []string
	EpisodeLabel string
	Episodes     []srcEpisode // 含服务端自用字段，不直接回客户端
}

func (d *srcDetail) public() map[string]any {
	eps := make([]map[string]any, 0, len(d.Episodes))
	for _, e := range d.Episodes {
		eps = append(eps, map[string]any{"number": e.Number, "url": e.URL})
	}
	tags := d.Tags
	if tags == nil {
		tags = []string{}
	}
	return map[string]any{
		"id": d.ID, "title": d.Title, "cover": d.Cover, "description": d.Description,
		"score": d.Score, "tags": tags, "episodeLabel": d.EpisodeLabel, "episodes": eps,
	}
}

type srcPlay struct {
	URL       string
	Referer   string
	Cookie    string
	UserAgent string
	Title     string
	Cover     string
}

type srcProvider struct {
	id, name, description, content string
	noDirect                       bool
	noDirectReason                 string
	mediaProxy                     bool
	coverDirect                    bool
	categories                     func() ([]map[string]any, error)
	home                           func() (map[string]any, error)
	category                       func(string, int) (map[string]any, error)
	search                         func(string, int) (map[string]any, error)
	detail                         func(string) (*srcDetail, error)
	episode                        func(string, int) (*srcPlay, error)
	refresh                        func(string, int) (*srcPlay, error) // 根地址签名过期时重签（黄果 AI）
}

var srcProviders = []*srcProvider{
	hjProvider(), jgProvider(), cfProvider(), hgaiProvider(), dsdProvider(),
}

func srcByID(id string) *srcProvider {
	for _, p := range srcProviders {
		if p.id == id {
			return p
		}
	}
	return nil
}

// ---------- 通用小工具（对应 Node util.js + 各 provider 的字段映射） ----------

func srcStr(v any) string {
	if v == nil {
		return ""
	}
	return asString(v)
}

func srcNum(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case json.Number:
		n, _ := x.Float64()
		return n
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case string:
		n, _ := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return n
	case bool:
		if x {
			return 1
		}
	}
	return 0
}

func srcTrunc(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

func srcCard(id, title, cover, desc, score, label, category string, tags []string, status string) map[string]any {
	if tags == nil {
		tags = []string{}
	}
	return map[string]any{
		"id": id, "title": title, "cover": cover, "description": desc, "score": score,
		"episodeLabel": label, "category": category, "tags": tags, "status": status,
	}
}

func srcCardsJSON(cards []map[string]any) []map[string]any {
	if cards == nil {
		return []map[string]any{}
	}
	return cards
}

// 首页三块的统一拼装（featured 取推荐前 5、homepageRecommend 前 6、homepageNewest 最新前 6）
func srcHomePayload(items, recommend, newest []map[string]any, recommendNext, newestNext any) map[string]any {
	featuredSrc := recommend
	if len(featuredSrc) == 0 {
		featuredSrc = items
	}
	featured := make([]map[string]any, 0, 5)
	for i, it := range featuredSrc {
		if i >= 5 {
			break
		}
		cp := map[string]any{}
		for k, v := range it {
			cp[k] = v
		}
		if srcStr(cp["description"]) == "" {
			cp["description"] = cp["title"]
		}
		featured = append(featured, cp)
	}
	take := func(list []map[string]any, n int) []map[string]any {
		if len(list) > n {
			list = list[:n]
		}
		return srcCardsJSON(list)
	}
	return map[string]any{
		"featured":          featured,
		"items":             srcCardsJSON(items),
		"homepageRecommend": take(recommend, 6),
		"homepageNewest":    take(newest, 6),
		"recommend":         map[string]any{"items": srcCardsJSON(recommend), "nextPage": recommendNext},
		"newest":            map[string]any{"items": srcCardsJSON(newest), "nextPage": newestNext},
	}
}

func srcNextPage(has bool, page int) any {
	if has {
		return page + 1
	}
	return nil
}

// ---------- 抓取（对应 util.requestVia：curl 出境，backendProxy 时走管理台代理） ----------

type srcFetchOpts struct {
	Method       string
	Headers      map[string]string
	Body         []byte
	Timeout      time.Duration
	MaxBytes     int
	BackendProxy bool   // 没显式代理时走管理台配置的后端代理（帝果/黄果 AI）
	Proxy        string // 显式代理（诊断探活的第二通道）
	Insecure     bool
}

func srcBackendProxy() string {
	if settingsStore != nil {
		if p := safeSrcProxy(settingsStore.get().BackendProxy); p != "" {
			return p
		}
	}
	return safeSrcProxy(cfg.BackendProxy)
}

func srcFetch(rawURL string, o srcFetchOpts) (*fetchResult, error) {
	headers := map[string]string{}
	for k, v := range o.Headers {
		headers[k] = v
	}
	if headers["User-Agent"] == "" {
		headers["User-Agent"] = srcUA
	}
	proxy := o.Proxy
	if proxy == "" && o.BackendProxy {
		proxy = srcBackendProxy()
	}
	timeout := o.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	maxBytes := o.MaxBytes
	if maxBytes <= 0 {
		maxBytes = 8 << 20
	}
	method := o.Method
	if method == "" {
		method = "GET"
	}
	// 有代理可切时直连别等满：首页总预算 15s，直连挂满再切代理就已经超时了
	effTimeout := timeout
	if proxy == "" && srcBackendProxy() != "" && effTimeout > 7*time.Second {
		effTimeout = 7 * time.Second
	}
	once := func() (*fetchResult, error) {
		return curlFetch(rawURL, fetchOptions{
			Method: method, Headers: headers, Body: o.Body, Proxy: proxy,
			Timeout: effTimeout, MaxBytes: maxBytes, Redirects: 5,
			// 不开 SSRF guard：provider 域名全是写死的、路径由服务端拼（id 都过正则/转义），
			// 不是用户输入；开 guard 反而会被 fake-IP DNS（198.18/15，国内代理环境常见）误杀。
			// Node 版元数据请求同样不走 guard，guard 只在 cover/stream 代理端点上。
			Guard: false, Insecure: o.Insecure,
		})
	}
	/*
	 * CloudFront 系源站（剧果 / 黄果旧版）在部分出口上连接随机被重置：
	 * NAS 实测单次成功率约 3/10，首页要连过好几请求，单发必挂、WebUI 直接
	 * 「网络走丢」；APK 能播是因为详情/播放有缓存与播放器重试。原版 Node 是
	 * keep-alive 长连接复用一条通路，Go 每请求新起 curl 就得自己扛重置：
	 * GET 并发竞速 4 路先到先得，POST 顺序重试 4 次（登录/取址可重发）。
	 * 只对传输层错误重试，HTTP 状态码原样返回给调用方判。
	 */
	var fr *fetchResult
	var err error
	if method == "GET" {
		type res struct {
			fr  *fetchResult
			err error
		}
		ch := make(chan res, 4)
		for i := 0; i < 4; i++ {
			go func() {
				f, e := once()
				ch <- res{f, e}
			}()
		}
		for i := 0; i < 4; i++ {
			r := <-ch
			if r.err == nil {
				fr, err = r.fr, nil
				break
			}
			err = r.err
		}
	} else {
		for i := 0; i < 4; i++ {
			if i > 0 {
				time.Sleep(300 * time.Millisecond)
			}
			fr, err = once()
			if err == nil {
				break
			}
		}
	}
	if err != nil && proxy == "" {
		// 直连全灭（CloudFront 出口重置）且管理台配了后端代理：换代理出口再打一轮。
		// 原版 Node 靠 keep-alive 通道记忆躲重置，Go 无长连接，代理是现成的通路。
		if bp := srcBackendProxy(); bp != "" {
			o.Proxy = bp
			return srcFetch(rawURL, o)
		}
	}
	if err != nil && !o.Insecure && regexp.MustCompile(`(?i)SSL|certificate|CERT|self.signed`).MatchString(err.Error()) {
		// 多域名轮换 + 共享 CDN 证书的站点（黄果 AI 等）证书名常对不上，内容本身没问题
		o.Insecure = true
		return srcFetch(rawURL, o)
	}
	return fr, err
}

// srcJSON 抓 JSON：非 2xx 或不是 JSON 都抛错（对应 util.getJSON，状态码文案由调用方拼）
func srcJSON(rawURL string, o srcFetchOpts) (any, *fetchResult, error) {
	if o.Headers == nil {
		o.Headers = map[string]string{}
	}
	if o.Headers["Accept"] == "" {
		o.Headers["Accept"] = "application/json, text/plain, */*"
	}
	fr, err := srcFetch(rawURL, o)
	if err != nil {
		return nil, nil, err
	}
	if fr.Status < 200 || fr.Status >= 300 {
		return nil, fr, fmt.Errorf("源站返回 %d", fr.Status)
	}
	var v any
	if json.Unmarshal(fr.Body, &v) != nil {
		return nil, fr, fmt.Errorf("源站返回的不是 JSON")
	}
	return v, fr, nil
}

// ---------- 内存缓存（对应 util.cached：过期不阻塞，后台刷新） ----------

type srcCacheEntry struct {
	value   any
	expires int64
}

var (
	srcCacheMu   sync.Mutex
	srcCacheMap  = map[string]*srcCacheEntry{}
	srcInflight  = map[string]chan struct{}{}
	srcCacheSize = 600
)

func srcCached(key string, ttl time.Duration, loader func() (any, error)) (any, error) {
	for {
		srcCacheMu.Lock()
		entry := srcCacheMap[key]
		fresh := entry != nil && (entry.expires == 0 || entry.expires >= nowMs())
		if fresh {
			v := entry.value
			srcCacheMu.Unlock()
			return v, nil
		}
		if wait, loading := srcInflight[key]; loading {
			if entry != nil { // 有旧值先给旧的，后台刷新在跑
				v := entry.value
				srcCacheMu.Unlock()
				return v, nil
			}
			srcCacheMu.Unlock()
			<-wait
			continue
		}
		done := make(chan struct{})
		srcInflight[key] = done
		stale := entry
		srcCacheMu.Unlock()

		load := func() (any, error) {
			v, err := loader()
			srcCacheMu.Lock()
			if err == nil {
				if len(srcCacheMap) >= srcCacheSize {
					n := 0
					for k := range srcCacheMap {
						delete(srcCacheMap, k)
						if n++; n > 100 {
							break
						}
					}
				}
				var exp int64
				if ttl > 0 {
					exp = nowMs() + ttl.Milliseconds()
				}
				srcCacheMap[key] = &srcCacheEntry{value: v, expires: exp}
			}
			delete(srcInflight, key)
			close(done)
			srcCacheMu.Unlock()
			return v, err
		}
		if stale != nil {
			go func() { _, _ = load() }()
			return stale.value, nil
		}
		return load()
	}
}

func srcCachedMap(key string, ttl time.Duration, loader func() (map[string]any, error)) (map[string]any, error) {
	v, err := srcCached(key, ttl, func() (any, error) { return loader() })
	if err != nil {
		return nil, err
	}
	m, _ := v.(map[string]any)
	return m, nil
}

func srcCachedCats(key string, ttl time.Duration, loader func() ([]map[string]any, error)) ([]map[string]any, error) {
	v, err := srcCached(key, ttl, func() (any, error) { return loader() })
	if err != nil {
		return nil, err
	}
	list, _ := v.([]map[string]any)
	return list, nil
}

func srcCachedDetail(key string, ttl time.Duration, loader func() (*srcDetail, error)) (*srcDetail, error) {
	v, err := srcCached(key, ttl, func() (any, error) { return loader() })
	if err != nil {
		return nil, err
	}
	d, _ := v.(*srcDetail)
	return d, nil
}

// 硬超时兜底（对应 index.js withTimeout）：通道再出问题也最多等这么久接到明确的错
func srcWithTimeout[T any](ms int, label string, fn func() (T, error)) (T, error) {
	type result struct {
		v   T
		err error
	}
	ch := make(chan result, 1)
	go func() {
		v, err := fn()
		ch <- result{v, err}
	}()
	if ms < 1000 {
		ms = 1000
	}
	select {
	case r := <-ch:
		return r.v, r.err
	case <-time.After(time.Duration(ms) * time.Millisecond):
		var zero T
		return zero, fmt.Errorf("%s超时（%ds 没响应）", label, int(math.Round(float64(ms)/1000)))
	}
}

// ---------- 路由 ----------

func registerSourcesRoutes(r *router) {
	r.GET("/api/sources", handleSourcesList)
	r.GET("/api/sources/diag", handleSourcesDiag)
	r.GET("/api/sources/:source/categories", handleSourceCategories)
	r.GET("/api/sources/:source/home", handleSourceHome)
	r.GET("/api/sources/:source/category", handleSourceCategory)
	r.GET("/api/sources/:source/search", handleSourceSearch)
	r.GET("/api/sources/:source/detail", handleSourceDetail)
	r.GET("/api/sources/:source/episode", handleSourceEpisode)
}

// gate：普通账号 token 与 WebUI 管理员 token 都放行（WebUI 也要能浏览私密源）
func srcGate(c *Ctx) bool {
	if downloadActor(c) == nil {
		jsonErr(c, 401, "登录已失效，请重新登录")
		return false
	}
	return true
}

func srcProviderOf(c *Ctx) *srcProvider {
	p := srcByID(c.param("source"))
	if p == nil {
		jsonErr(c, 404, "未知的源")
	}
	return p
}

func handleSourcesList(c *Ctx) {
	if !srcGate(c) {
		return
	}
	sources := make([]map[string]any, 0, len(srcProviders))
	for _, p := range srcProviders {
		sources = append(sources, map[string]any{
			"id": p.id, "name": p.name, "description": p.description, "content": p.content,
		})
	}
	jsonOK(c, map[string]any{"sources": sources})
}

func handleSourceCategories(c *Ctx) {
	if !srcGate(c) {
		return
	}
	p := srcProviderOf(c)
	if p == nil {
		return
	}
	items, err := p.categories()
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	if items == nil {
		items = []map[string]any{}
	}
	jsonOK(c, map[string]any{"items": items})
}

// 详情（含分集）统一入口：预热和路由共用同一份缓存
func srcDetailOf(p *srcProvider, id string) (*srcDetail, error) {
	return srcCachedDetail(p.id+":detail:"+id, 5*time.Minute, func() (*srcDetail, error) {
		return p.detail(id)
	})
}

func srcFlattenItems(payload map[string]any) []map[string]any {
	var out []map[string]any
	add := func(v any) {
		for _, it := range asSlice(v) {
			if m := asMap(it); m != nil && srcStr(m["id"]) != "" {
				out = append(out, m)
			}
		}
	}
	if payload == nil {
		return out
	}
	add(payload["items"])
	add(payload["featured"])
	add(payload["homepageRecommend"])
	add(payload["homepageNewest"])
	if rec := asMap(payload["recommend"]); rec != nil {
		add(rec["items"])
	}
	if nw := asMap(payload["newest"]); nw != nil {
		add(nw["items"])
	}
	return out
}

// 详情预热：列表前几部先把详情（含分集）取回来，点进去分集立刻出来
func srcWarmDetails(p *srcProvider, items []map[string]any, limit int) {
	ids := []string{}
	for _, it := range items {
		if id := srcStr(it["id"]); id != "" {
			ids = append(ids, id)
		}
		if len(ids) >= limit {
			break
		}
	}
	if len(ids) == 0 {
		return
	}
	go func() {
		time.Sleep(700 * time.Millisecond)
		for _, id := range ids {
			_, _ = srcDetailOf(p, id)
			time.Sleep(260 * time.Millisecond)
		}
	}()
}

/*
 * 首屏封面预热：列表一给出去就在后台把前几张图取回来（loadSourceCover 与路由共用
 * 同一份缓存/熔断/镜像逻辑），用户真正请求时就是内存命中。
 * 三路并发、首张延后 400ms 起 —— 别和刚返回的列表数据抢连接。失败静默。
 */
func srcWarmCovers(p *srcProvider, items []map[string]any, limit int) {
	var urls []string
	for _, item := range items {
		if len(urls) >= limit {
			break
		}
		cover := srcStr(item["cover"])
		if (strings.HasPrefix(cover, "http://") || strings.HasPrefix(cover, "https://")) &&
			!containsString(urls, cover) {
			urls = append(urls, cover)
		}
	}
	if len(urls) == 0 {
		return
	}
	var mu sync.Mutex
	index := 0
	step := func() {
		for {
			mu.Lock()
			if index >= len(urls) {
				mu.Unlock()
				return
			}
			cover := urls[index]
			index++
			mu.Unlock()
			loadSourceCover(p.id, cover)
			time.Sleep(120 * time.Millisecond)
		}
	}
	for lane := 0; lane < 3; lane++ {
		go func(lane int) {
			time.Sleep(time.Duration(400+lane*160) * time.Millisecond)
			step()
		}(lane)
	}
}

func handleSourceHome(c *Ctx) {
	if !srcGate(c) {
		return
	}
	p := srcProviderOf(c)
	if p == nil {
		return
	}
	data, err := srcWithTimeout(15000, "首页", func() (map[string]any, error) {
		return srcCachedMap(p.id+":home", 5*time.Minute, p.home)
	})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	jsonOK(c, data)
	// 首屏预热：App 开始画格子的同时，后端已经在把封面和前几部的分集取回来
	srcWarmCovers(p, srcFlattenItems(data), 9)
	srcWarmDetails(p, srcFlattenItems(data), 3)
}

func handleSourceCategory(c *Ctx) {
	if !srcGate(c) {
		return
	}
	p := srcProviderOf(c)
	if p == nil {
		return
	}
	slug := c.query("slug")
	page := clampInt(c.query("page"), 1, 1, 200)
	data, err := srcWithTimeout(15000, "分类", func() (map[string]any, error) {
		return srcCachedMap(fmt.Sprintf("%s:cat:%s:%d", p.id, slug, page), 3*time.Minute, func() (map[string]any, error) {
			return p.category(slug, page)
		})
	})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	jsonOK(c, data)
	items := srcFlattenItems(data)
	srcWarmCovers(p, items, 9)
	if page == 1 {
		srcWarmDetails(p, items, 3)
	}
	// 预取下一页：滑到底才发请求的话那一次要现场等一趟源站
	if next := toInt(data["nextPage"]); next > page && next <= 200 {
		go func() {
			_, _ = srcCachedMap(fmt.Sprintf("%s:cat:%s:%d", p.id, slug, next), 3*time.Minute, func() (map[string]any, error) {
				return p.category(slug, next)
			})
		}()
	}
}

func handleSourceSearch(c *Ctx) {
	if !srcGate(c) {
		return
	}
	p := srcProviderOf(c)
	if p == nil {
		return
	}
	keyword := srcTrunc(strings.TrimSpace(c.query("q")), 80)
	page := clampInt(c.query("page"), 1, 1, 50)
	if keyword == "" {
		jsonOK(c, map[string]any{"items": []map[string]any{}, "nextPage": nil})
		return
	}
	data, err := p.search(keyword, page)
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	jsonOK(c, data)
}

func handleSourceDetail(c *Ctx) {
	if !srcGate(c) {
		return
	}
	p := srcProviderOf(c)
	if p == nil {
		return
	}
	id := c.query("id")
	info, err := srcWithTimeout(18000, "详情", func() (*srcDetail, error) {
		return srcDetailOf(p, id)
	})
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	jsonOK(c, info.public())
}

/* ---------------- 网络模式 ----------------
 * 1 仅直连 / 2 仅代理 / 3 走后端转发（默认），语义与 Node 版一致：
 *   1 → 只发源站真实地址，播放器自己连，后端不代取一个字节
 *   2 → 后端经代理取流（carry=1 的原生端改为本机带局域网代理直连，下发真实地址）
 *   3 → 后端直连取流（默认，最稳）
 * 令牌里带逐请求代理（proxy_routes.go sourceMediaToken.Proxy）：
 * net=2 用客户端传上来的代理（没传退管理台代理），mediaProxy 源（帝果）
 * 预置管理台代理；清单/密钥/分片逐层继承同一通道。
 */

const (
	srcNetDirect  = 1
	srcNetProxy   = 2
	srcNetBackend = 3
)

func safeSrcProxy(raw string) string {
	value := strings.TrimSpace(raw)
	if len(value) > 200 {
		value = value[:200]
	}
	if value == "" {
		return ""
	}
	u, err := url.Parse(value)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "socks5") {
		return ""
	}
	return value
}

func srcNetOf(c *Ctx) (mode int, proxy string, badProxy bool) {
	mode = toInt(c.query("net"))
	if mode == srcNetDirect {
		return mode, "", false
	}
	if mode != srcNetProxy {
		return srcNetBackend, "", false
	}
	raw := strings.TrimSpace(c.query("proxy"))
	if own := safeSrcProxy(raw); own != "" {
		return mode, own, false
	}
	return mode, srcBackendProxy(), raw != ""
}

// 回给播放器的绝对地址前缀（对应 util.baseUrlOf）：优先反代透传的 x-forwarded-proto
func srcBaseURL(c *Ctx) string {
	host := c.R.Host
	forwarded := strings.ToLower(strings.TrimSpace(strings.Split(c.R.Header.Get("X-Forwarded-Proto"), ",")[0]))
	protocol := "http"
	if forwarded == "https" || forwarded == "http" {
		protocol = forwarded
	} else if c.R.TLS != nil {
		protocol = "https"
	}
	return protocol + "://" + host
}

var srcMP4RE = regexp.MustCompile(`(?i)\.mp4(\?|$)`)

func handleSourceEpisode(c *Ctx) {
	if !srcGate(c) {
		return
	}
	p := srcProviderOf(c)
	if p == nil {
		return
	}
	id := c.query("id")
	number := clampInt(c.query("episode"), 1, 1, 100000)
	net, proxy, badProxy := srcNetOf(c)
	carry := c.query("carry") == "1"
	if net == srcNetProxy && !carry && proxy == "" {
		if badProxy {
			jsonErr(c, 400, "代理地址格式不支持，只接受 http:// 或 socks5://")
		} else {
			jsonErr(c, 400, "「仅代理」还没给后端配代理地址：让管理员在管理台配好")
		}
		return
	}
	info, err := p.episode(id, number)
	if err != nil {
		jsonErr(c, 502, err.Error())
		return
	}
	headers := map[string]any{}
	if info.Referer != "" {
		headers["Referer"] = info.Referer
	}
	if info.Cookie != "" {
		headers["Cookie"] = info.Cookie
	}
	if info.UserAgent != "" {
		headers["User-Agent"] = info.UserAgent
	}
	/*
	 * 有些源的「页面」和「媒体」是两套风控：帝果详情页只是让你看，真取分片时
	 * 机房出口一律 403/超时。这类源声明 mediaProxy，令牌里直接预置管理台代理 ——
	 * 与其让播放器先吃一次 403 再回退，不如一开始就走对的路。
	 * 令牌代理只服务于「后端代取」的两条路（WebUI 仅代理 / 后端转发）；
	 * 原生端仅代理带 carry=1，走本机局域网代理直连，不签令牌。
	 */
	managedProxy := srcBackendProxy()
	mediaProxy := proxy
	if p.mediaProxy && managedProxy != "" {
		mediaProxy = managedProxy
	}
	// 令牌绑账号、10 分钟过期（proxy_routes.go）；播放地址只带 t，
	// 源地址/Referer/Cookie/UA 全在密封令牌里，不下发给客户端。
	mediaURL := func() string {
		uid := ""
		if actor := downloadActor(c); actor != nil {
			uid = actor.UserID
			if uid == "" {
				uid = actor.Owner // WebUI 管理员 token
			}
		}
		token := issueSourceToken(sourceMediaToken{
			UserID: uid, URL: info.URL, Referer: info.Referer,
			Cookie: info.Cookie, UserAgent: info.UserAgent,
			Source: p.id, ID: id, Episode: number, Proxy: mediaProxy,
		})
		path := "/api/sources/play.m3u8"
		if srcMP4RE.MatchString(info.URL) {
			// 后缀决定播放器怎么解：mp4 挂 .m3u8 会被当 HLS 解析，直接报 manifest 错误
			path = "/api/sources/stream"
		}
		return srcBaseURL(c) + path + "?t=" + token
	}

	if net == srcNetDirect && p.noDirect && !carry {
		notice := p.noDirectReason
		if notice == "" {
			notice = p.name + "的分片要签名 Cookie / Referer，浏览器跨域带不上，已自动改由后端转发"
		}
		jsonOK(c, map[string]any{
			"id": id, "episode": number, "title": info.Title, "cover": info.Cover,
			"source": mediaURL(), "net": srcNetBackend, "fallback": true, "notice": notice, "nextUrl": "",
		})
		return
	}
	if net == srcNetDirect || (net == srcNetProxy && carry) {
		mime := "application/vnd.apple.mpegurl"
		if srcMP4RE.MatchString(info.URL) {
			mime = "video/mp4"
		}
		jsonOK(c, map[string]any{
			"id": id, "episode": number, "title": info.Title, "cover": info.Cover,
			"source": info.URL, "direct": true, "net": net, "headers": headers,
			"requiresCredentials": info.Cookie != "", "mimeType": mime, "nextUrl": "",
		})
		return
	}
	jsonOK(c, map[string]any{
		"id": id, "episode": number, "title": info.Title, "cover": info.Cover,
		"source": mediaURL(), "net": net, "nextUrl": "",
	})
}

/* ---------------- 一键体检（对应 index.js diagnose） ---------------- */

const srcDiagUA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"

func handleSourcesDiag(c *Ctx) {
	if !srcGate(c) {
		return
	}
	site := c.query("site")
	var targets []*srcProvider
	if site != "" {
		if p := srcByID(site); p != nil {
			targets = []*srcProvider{p}
		}
	} else {
		targets = srcProviders
	}
	if len(targets) == 0 {
		jsonErr(c, 404, "未知的源")
		return
	}
	results := []map[string]any{}
	for _, p := range targets {
		started := time.Now()
		budget := 22000
		if site != "" {
			budget = 35000
		}
		steps := srcDiagnose(p, budget)
		ok := len(steps) > 0
		for _, s := range steps {
			if s["ok"] != true {
				ok = false
			}
		}
		results = append(results, map[string]any{
			"id": p.id, "name": p.name, "ms": time.Since(started).Milliseconds(), "ok": ok, "steps": steps,
		})
	}
	jsonOK(c, map[string]any{"results": results})
}

func srcDiagnose(p *srcProvider, budgetMs int) []map[string]any {
	deadline := time.Now().Add(time.Duration(budgetMs) * time.Millisecond)
	steps := []map[string]any{}
	// run 返回 (值, 是否继续)：required 步失败即停
	run := func(name string, required bool, fn func() (any, string, error)) (any, bool) {
		left := int(time.Until(deadline).Milliseconds())
		if left <= 800 {
			steps = append(steps, map[string]any{"name": name, "ok": false, "ms": 0, "detail": "体检总时长超限（前面几步已经用完预算）"})
			return nil, false
		}
		started := time.Now()
		timeout := left
		if timeout > 15000 {
			timeout = 15000
		}
		type res struct {
			v      any
			detail string
			err    error
		}
		v, err := srcWithTimeout(timeout, name, func() (res, error) {
			val, detail, ferr := fn()
			return res{val, detail, ferr}, nil
		})
		ms := time.Since(started).Milliseconds()
		if err != nil {
			steps = append(steps, map[string]any{"name": name, "ok": false, "ms": ms, "detail": err.Error()})
			return nil, !required
		}
		if v.err != nil {
			steps = append(steps, map[string]any{"name": name, "ok": false, "ms": ms, "detail": v.err.Error()})
			return nil, !required
		}
		steps = append(steps, map[string]any{"name": name, "ok": true, "ms": ms, "detail": v.detail})
		return v.v, true
	}

	homeV, cont := run("首页", true, func() (any, string, error) {
		data, err := p.home()
		if err != nil {
			return nil, "", err
		}
		items := srcFlattenItems(data)
		// Node 版取 homepageRecommend || items || featured || recommend 的首条
		var first map[string]any
		for _, key := range []string{"homepageRecommend", "items", "featured"} {
			if list := asSlice(data[key]); len(list) > 0 {
				first = asMap(list[0])
				break
			}
		}
		if first == nil && len(items) > 0 {
			first = items[0]
		}
		if first == nil {
			return nil, "", fmt.Errorf("没有条目")
		}
		return first, fmt.Sprintf("%d 条，首条《%s》", len(items), srcStr(first["title"])), nil
	})
	if !cont {
		return steps
	}
	home, _ := homeV.(map[string]any)
	homeID := srcStr(home["id"])

	run("分类", false, func() (any, string, error) {
		items, err := p.categories()
		if err != nil {
			return nil, "", err
		}
		if len(items) == 0 {
			return nil, "", fmt.Errorf("分类为空")
		}
		names := []string{}
		for i, it := range items {
			if i >= 4 {
				break
			}
			names = append(names, srcStr(it["name"]))
		}
		return nil, fmt.Sprintf("%d 个：%s", len(items), strings.Join(names, "/")), nil
	})
	run("详情", false, func() (any, string, error) {
		detail, err := p.detail(homeID)
		if err != nil {
			return nil, "", err
		}
		if len(detail.Episodes) == 0 {
			return nil, "", fmt.Errorf("没有分集")
		}
		return nil, fmt.Sprintf("%d 集", len(detail.Episodes)), nil
	})
	infoV, cont := run("播放地址", true, func() (any, string, error) {
		info, err := p.episode(homeID, 1)
		if err != nil {
			return nil, "", err
		}
		if info == nil || info.URL == "" {
			return nil, "", fmt.Errorf("源站没给地址")
		}
		return info, srcTrunc(info.URL, 96), nil
	})
	if !cont {
		return steps
	}
	info, _ := infoV.(*srcPlay)
	headers := map[string]string{"User-Agent": srcDiagUA, "Accept": "*/*"}
	if info.UserAgent != "" {
		headers["User-Agent"] = info.UserAgent
	}
	if info.Referer != "" {
		headers["Referer"] = info.Referer
	}
	if info.Cookie != "" {
		headers["Cookie"] = info.Cookie
	}
	// 先直连，被 5xx 或连接错误挡回来时经管理台后端代理再来一次
	probe := func(rawURL string, maxBytes int, timeout time.Duration) (*fetchResult, error) {
		fr, err := srcFetch(rawURL, srcFetchOpts{Headers: headers, MaxBytes: maxBytes, Timeout: timeout})
		if err != nil || fr.Status >= 500 {
			if fallback := srcBackendProxy(); fallback != "" {
				return srcFetch(rawURL, srcFetchOpts{Headers: headers, MaxBytes: maxBytes, Timeout: timeout, Proxy: fallback})
			}
			if err != nil {
				return nil, err
			}
		}
		return fr, nil
	}
	fetchText := func(rawURL string) (string, error) {
		fr, err := probe(rawURL, 64<<20, 10*time.Second)
		if err != nil {
			return "", err
		}
		if fr.Status != 200 {
			return "", fmt.Errorf("源站返回 %d", fr.Status)
		}
		return string(fr.Body), nil
	}
	firstURI := func(text string) string {
		for _, line := range strings.Split(text, "\n") {
			if v := strings.TrimSpace(line); v != "" && !strings.HasPrefix(v, "#") {
				return v
			}
		}
		return ""
	}
	resolve := func(uri, base string) string {
		b, err := url.Parse(base)
		if err != nil {
			return uri
		}
		u, err := url.Parse(uri)
		if err != nil {
			return uri
		}
		return b.ResolveReference(u).String()
	}

	baseURL := info.URL
	playlist := ""
	_, cont = run("清单", true, func() (any, string, error) {
		text, err := fetchText(info.URL)
		if err != nil {
			return nil, "", err
		}
		if !strings.HasPrefix(text, "#EXTM3U") {
			return nil, "", fmt.Errorf("不是 m3u8")
		}
		playlist = text
		return nil, fmt.Sprintf("%d 行", len(strings.Split(text, "\n"))), nil
	})
	if !cont {
		return steps
	}
	for round := 0; round < 2 && strings.Contains(playlist, "#EXT-X-STREAM-INF"); round++ {
		uri := firstURI(playlist)
		if uri == "" {
			break
		}
		next := resolve(uri, baseURL)
		name := "子清单"
		if round > 0 {
			name = "子清单(2)"
		}
		textV, _ := run(name, false, func() (any, string, error) {
			body, err := fetchText(next)
			if err != nil {
				return nil, "", err
			}
			if !strings.HasPrefix(body, "#EXTM3U") {
				return nil, "", fmt.Errorf("不是 m3u8")
			}
			return body, fmt.Sprintf("%d 行", len(strings.Split(body, "\n"))), nil
		})
		text, _ := textV.(string)
		if text == "" {
			break
		}
		baseURL = next
		playlist = text
	}

	var keyBuf, keyIV []byte
	keyLine := ""
	for _, line := range strings.Split(playlist, "\n") {
		if strings.HasPrefix(line, "#EXT-X-KEY") && !strings.Contains(line, "METHOD=NONE") {
			keyLine = line
			break
		}
	}
	if m := regexp.MustCompile(`URI="([^"]+)"`).FindStringSubmatch(keyLine); m != nil {
		if ivm := regexp.MustCompile(`(?i)IV=0x([0-9a-f]+)`).FindStringSubmatch(keyLine); ivm != nil {
			ivHex := ivm[1]
			for len(ivHex) < 32 {
				ivHex += "0"
			}
			keyIV, _ = hex.DecodeString(ivHex[:32])
		}
		keyURL := resolve(m[1], baseURL)
		run("解密密钥", false, func() (any, string, error) {
			fr, err := probe(keyURL, 8192, 10*time.Second)
			if err != nil {
				return nil, "", err
			}
			if fr.Status != 200 {
				return nil, "", fmt.Errorf("源站返回 %d", fr.Status)
			}
			if len(fr.Body) != 16 {
				return nil, "", fmt.Errorf("返回 %d 字节，应为 16", len(fr.Body))
			}
			keyBuf = fr.Body
			return nil, "16 字节，AES-128 正常", nil
		})
	}

	var segmentBody []byte
	if segment := firstURI(playlist); segment != "" {
		segURL := resolve(segment, baseURL)
		run("分片", false, func() (any, string, error) {
			fr, err := probe(segURL, 64<<20, 12*time.Second)
			if err != nil {
				return nil, "", err
			}
			if fr.Status != 200 {
				return nil, "", fmt.Errorf("源站返回 %d", fr.Status)
			}
			segmentBody = fr.Body
			return nil, fmt.Sprintf("%dKB", int(math.Round(float64(len(fr.Body))/1024))), nil
		})
	}
	if len(segmentBody) > 0 && len(keyBuf) == 16 {
		run("首片解密", false, func() (any, string, error) {
			plain := srcDecryptFirstSegment(segmentBody, keyBuf, keyIV)
			if plain == nil {
				return nil, "", fmt.Errorf("AES 解密失败：密钥或 IV 与分片不匹配")
			}
			isTS := len(plain) > 188*2 && plain[0] == 0x47 && plain[188] == 0x47 && plain[376] == 0x47
			isMP4 := len(plain) > 8 && string(plain[4:8]) == "ftyp"
			if !isTS && !isMP4 {
				return nil, "", fmt.Errorf("解密后既不是 TS 也不是 fMP4，密钥不对")
			}
			kind := "fMP4"
			if isTS {
				kind = "TS"
			}
			return nil, fmt.Sprintf("%s 可解码，%dKB", kind, int(math.Round(float64(len(plain))/1024))), nil
		})
	} else if len(segmentBody) > 188 && segmentBody[0] == 0x47 {
		run("首片可解码", false, func() (any, string, error) {
			return nil, "未加密 TS，188 字节对齐", nil
		})
	}
	return steps
}

func srcDecryptFirstSegment(data, key, iv []byte) []byte {
	if len(iv) != 16 {
		iv = make([]byte, 16)
	}
	block, err := aes.NewCipher(key)
	if err != nil || len(data) == 0 || len(data)%aes.BlockSize != 0 {
		return nil
	}
	out := make([]byte, len(data))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(out, data)
	// PKCS7 填充优先，剥不掉就按无填充原样返回（有些打包器不填）
	if pad := int(out[len(out)-1]); pad > 0 && pad <= 16 && pad <= len(out) {
		ok := true
		for _, b := range out[len(out)-pad:] {
			if int(b) != pad {
				ok = false
			}
		}
		if ok {
			return out[:len(out)-pad]
		}
	}
	return out
}

/* ================= 剧果（huangju.js） ================= */

const (
	hjAPI  = "https://api.huangju.net"
	hjSite = "https://huangju.net"
	hjUA   = "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.91 Mobile Safari/537.36"
)

func hjHeaders() map[string]string {
	return map[string]string{
		"User-Agent": hjUA, "Referer": hjSite + "/", "Origin": hjSite,
		"Accept-Language": "zh-CN,zh;q=0.9",
	}
}

func hjAPIGet(path string) (any, error) {
	v, _, err := srcJSON(hjAPI+path, srcFetchOpts{Headers: hjHeaders(), Timeout: 15 * time.Second})
	return v, err
}

func hjCard(row map[string]any) map[string]any {
	categories := []string{}
	if cat := asMap(row["category"]); cat != nil && srcStr(cat["name"]) != "" {
		categories = append(categories, srcStr(cat["name"]))
	}
	for _, entry := range asSlice(row["categories"]) {
		name := srcStr(entry)
		if m := asMap(entry); m != nil {
			name = srcStr(m["name"])
		}
		if name != "" && !containsStr(categories, name) {
			categories = append(categories, name)
		}
	}
	tags := append([]string{}, categories...)
	if srcStr(row["region"]) != "" {
		tags = append(tags, srcStr(row["region"]))
	}
	if srcNum(row["year"]) != 0 {
		tags = append(tags, fmt.Sprintf("%v年", trimNum(row["year"])))
	}
	score := srcNum(row["score"])
	scoreStr := ""
	if score > 0 && score <= 10 {
		tags = append(tags, "评分 "+trimNum(row["score"]))
		scoreStr = fmt.Sprintf("%.1f", score)
	}
	if len(tags) > 5 {
		tags = tags[:5]
	}
	episodes := int(srcNum(row["totalEpisodes"]))
	status := srcStr(row["status"])
	if status == "completed" {
		status = "finished"
	}
	label := ""
	if status == "finished" {
		label = fmt.Sprintf("全 %d 集", episodes)
	} else if episodes > 0 {
		label = fmt.Sprintf("更新至 %d 集", episodes)
	}
	category := "短剧"
	if len(categories) > 0 {
		category = categories[0]
	}
	cover := srcStr(row["coverUrl"])
	if cover == "" {
		cover = srcStr(row["coverHUrl"])
	}
	st := ""
	if status == "finished" || status == "ongoing" {
		st = status
	}
	return srcCard(
		fmt.Sprintf("%s-%s", srcStr(row["slug"]), trimNum(row["id"])),
		srcTrunc(srcStr(row["title"]), 200), cover,
		srcTrunc(srcStr(row["description"]), 4000), scoreStr, label, category, tags, st,
	)
}

func containsStr(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// trimNum 把 JSON 数字按 JS String() 的样子输出（整数不带小数点）
func trimNum(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	n := srcNum(v)
	if n == math.Trunc(n) {
		return strconv.FormatInt(int64(n), 10)
	}
	return strconv.FormatFloat(n, 'f', -1, 64)
}

func hjCategories() ([]map[string]any, error) {
	return srcCachedCats("huangju:categories", 6*time.Hour, func() ([]map[string]any, error) {
		v, err := hjAPIGet("/categories")
		if err != nil {
			return nil, err
		}
		list := []map[string]any{{"id": "", "name": "全部"}, {"id": "new", "name": "最新"}}
		seen := map[string]bool{"": true, "new": true}
		for _, entry := range asSlice(v) {
			row := asMap(entry)
			id := srcStr(row["slug"])
			if id == "" || id == "hot" || seen[id] {
				continue
			}
			seen[id] = true
			name := srcStr(row["name"])
			if name == "" {
				name = id
			}
			list = append(list, map[string]any{"id": id, "name": name})
			if len(list) >= 40 {
				break
			}
		}
		return list, nil
	})
}

func hjList(query map[string]string, page int) ([]map[string]any, any, int, error) {
	params := url.Values{}
	params.Set("page", strconv.Itoa(page))
	for k, v := range query {
		if v != "" {
			params.Set(k, v)
		}
	}
	v, err := hjAPIGet("/dramas?" + params.Encode())
	if err != nil {
		return nil, nil, 0, err
	}
	data := asMap(v)
	rows := asSlice(data["items"])
	items := make([]map[string]any, 0, len(rows))
	for _, entry := range rows {
		if row := asMap(entry); row != nil {
			items = append(items, hjCard(row))
		}
	}
	pageSize := int(srcNum(data["pageSize"]))
	if pageSize == 0 {
		pageSize = 20
	}
	total := int(srcNum(data["total"]))
	var next any
	if total > 0 {
		next = srcNextPage(page < int(math.Ceil(float64(total)/float64(pageSize))), page)
	} else {
		next = srcNextPage(len(rows) >= pageSize, page)
	}
	return items, next, total, nil
}

func hjHome() (map[string]any, error) {
	type out struct {
		items []map[string]any
		next  any
		err   error
	}
	hotCh, newCh := make(chan out, 1), make(chan out, 1)
	go func() {
		items, next, _, err := hjList(map[string]string{"sort": "hot"}, 1)
		hotCh <- out{items, next, err}
	}()
	go func() {
		items, next, _, err := hjList(map[string]string{"sort": "new"}, 1)
		newCh <- out{items, next, err}
	}()
	hot, newest := <-hotCh, <-newCh
	if hot.err != nil {
		return nil, hot.err
	}
	if newest.err != nil {
		return nil, newest.err
	}
	recommend := hot.items
	if len(recommend) > 6 {
		recommend = recommend[:6]
	}
	newestTop := newest.items
	if len(newestTop) > 6 {
		newestTop = newestTop[:6]
	}
	payload := srcHomePayload(hot.items, recommend, newestTop, hot.next, newest.next)
	// Node 版 recommend.items 是整页热门、homepageRecommend 才是前 6
	payload["recommend"] = map[string]any{"items": srcCardsJSON(hot.items), "nextPage": hot.next}
	payload["newest"] = map[string]any{"items": srcCardsJSON(newest.items), "nextPage": newest.next}
	return payload, nil
}

func hjCategory(slug string, page int) (map[string]any, error) {
	query := map[string]string{"category": slug}
	if slug == "new" {
		query = map[string]string{"sort": "new"}
	}
	items, next, _, err := hjList(query, page)
	if err != nil {
		return nil, err
	}
	return map[string]any{"items": srcCardsJSON(items), "nextPage": next}, nil
}

func hjSearch(keyword string, page int) (map[string]any, error) {
	items, next, _, err := hjList(map[string]string{"q": keyword}, page)
	if err != nil {
		return nil, err
	}
	return map[string]any{"items": srcCardsJSON(items), "nextPage": next}, nil
}

var hjIDRE = regexp.MustCompile(`(?i)^[a-z0-9-]+-\d+$`)

func hjDetail(id string) (*srcDetail, error) {
	if !hjIDRE.MatchString(id) {
		return nil, fmt.Errorf("无效剧集")
	}
	return srcCachedDetail("huangju:detail-cache:"+id, 10*time.Minute, func() (*srcDetail, error) {
		v, err := hjAPIGet("/dramas/" + url.PathEscape(id))
		if err != nil {
			return nil, err
		}
		row := asMap(v)
		episodes := []srcEpisode{}
		for i, entry := range asSlice(row["episodes"]) {
			ep := asMap(entry)
			if ep == nil || ep["playable"] == false {
				continue
			}
			number := int(srcNum(ep["epNo"]))
			if number == 0 {
				number = i + 1
			}
			title := srcStr(ep["title"])
			if title == "" {
				title = fmt.Sprintf("第 %d 集", number)
			}
			episodes = append(episodes, srcEpisode{
				Number: number, EpisodeID: srcStr(ep["id"]), Title: title,
				URL: hjSite + "/episode/" + srcStr(ep["id"]),
			})
		}
		sort.Slice(episodes, func(i, j int) bool { return episodes[i].Number < episodes[j].Number })
		if len(episodes) == 0 {
			return nil, fmt.Errorf("这一部没有可播放的分集")
		}
		info := hjCard(row)
		return &srcDetail{
			ID: id, Title: srcStr(info["title"]), Cover: srcStr(info["cover"]),
			Description: srcStr(info["description"]), Score: srcStr(info["score"]),
			Tags: info["tags"].([]string), EpisodeLabel: fmt.Sprintf("共 %d 集", len(episodes)),
			Episodes: episodes,
		}, nil
	})
}

func hjEpisode(id string, number int) (*srcPlay, error) {
	info, err := hjDetail(id)
	if err != nil {
		return nil, err
	}
	var hit *srcEpisode
	for i := range info.Episodes {
		if info.Episodes[i].Number == number {
			hit = &info.Episodes[i]
		}
	}
	if hit == nil || hit.EpisodeID == "" {
		return nil, fmt.Errorf("这一集不存在")
	}
	// 同 srcFetch：CloudFront 出口随机重置，/play 单发成功率约 3/10，重试到通为止
	var status int
	var respHeaders http.Header
	var body []byte
	for i := 0; i < 6; i++ {
		if i > 0 {
			time.Sleep(300 * time.Millisecond)
		}
		proxy := ""
		if i >= 3 {
			proxy = srcBackendProxy()
		}
		status, respHeaders, body, err = hjPlayFetch(hjAPI+"/play/"+url.PathEscape(hit.EpisodeID), proxy)
		if err == nil {
			break
		}
	}
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("源站返回 %d", status)
	}
	var payload map[string]any
	if json.Unmarshal(body, &payload) != nil {
		return nil, fmt.Errorf("源站返回的不是 JSON")
	}
	playURL := srcStr(payload["url"])
	if !regexp.MustCompile(`(?i)^https?://`).MatchString(playURL) {
		return nil, fmt.Errorf("源站没有给出播放地址")
	}
	cookies := []string{}
	for _, line := range respHeaders.Values("Set-Cookie") {
		pair := strings.TrimSpace(strings.Split(line, ";")[0])
		if strings.HasPrefix(pair, "CloudFront-") {
			cookies = append(cookies, pair)
		}
	}
	return &srcPlay{
		URL: playURL, Referer: hjSite + "/", Cookie: strings.Join(cookies, "; "),
		Title: info.Title, Cover: info.Cover,
	}, nil
}

// hjPlayFetch 单独抓 /play：curlFetch 的 parseHeaders 用 Header.Set，
// 多条 Set-Cookie 只剩最后一条，而剧果分片要三个 CloudFront 签名 cookie 齐了才放行。
// 这里同样走 curl，只是响应头用 Add 保留全部。
func hjPlayFetch(rawURL, proxy string) (int, http.Header, []byte, error) {
	cur := rawURL
	for hop := 0; hop < 4; hop++ {
		args := []string{"-sS", "--max-time", "15"}
		if proxy != "" {
			args = append(args, "-x", proxy)
		}
		for k, v := range hjHeaders() {
			args = append(args, "-H", k+": "+v)
		}
		args = append(args, "-D", "-", "-o", "-", "-w", "\n__STATUS__%{http_code}", cur)
		out, err := exec.Command("curl", args...).Output()
		if err != nil {
			return 0, nil, nil, err
		}
		marker := bytes.LastIndex(out, []byte("\n__STATUS__"))
		if marker < 0 {
			return 0, nil, nil, fmt.Errorf("curl 输出异常")
		}
		status, _ := strconv.Atoi(strings.TrimSpace(string(out[marker+len("\n__STATUS__"):])))
		headBody := out[:marker]
		hdrs := http.Header{}
		body := headBody
		for {
			end := bytes.Index(body, []byte("\r\n\r\n"))
			if end < 0 {
				break
			}
			block := body[:end]
			rest := body[end+4:]
			first := string(block)
			if i := strings.Index(first, "\r\n"); i >= 0 {
				first = first[:i]
			}
			if strings.Contains(strings.ToLower(first), "connection established") || strings.HasPrefix(first, "HTTP/1.1 100") || strings.HasPrefix(first, "HTTP/2 100") {
				body = rest
				continue
			}
			for _, line := range strings.Split(string(block), "\r\n") {
				if i := strings.Index(line, ":"); i > 0 {
					hdrs.Add(strings.TrimSpace(line[:i]), strings.TrimSpace(line[i+1:]))
				}
			}
			body = rest
			break
		}
		if status >= 300 && status < 400 && hdrs.Get("Location") != "" {
			base, berr := url.Parse(cur)
			next, perr := url.Parse(hdrs.Get("Location"))
			if berr != nil || perr != nil {
				return status, hdrs, body, nil
			}
			cur = base.ResolveReference(next).String()
			continue
		}
		return status, hdrs, body, nil
	}
	return 0, nil, nil, fmt.Errorf("重定向次数过多")
}

func hjProvider() *srcProvider {
	return &srcProvider{
		id: "huangju", name: "剧果", description: "热门 · 最新 · 分类短剧", content: "短剧",
		// 分片靠 Set-Cookie 下发的 CloudFront 签名，浏览器带不上 Cookie
		noDirect:   true,
		categories: hjCategories, home: hjHome, category: hjCategory,
		search: hjSearch, detail: hjDetail, episode: hjEpisode,
	}
}

/* ================= 禁果短剧（jinguoduanju.js） ================= */

var jgBases = []string{"https://jinguoduanju.app/api/v1", "https://jgdj.app/api/v1", "https://play.jinguoduanju.app/api/v1"}

const jgUA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"

var jgState = struct {
	sync.Mutex
	base, site, token, device string
	catalog                   []any
	catalogAt                 int64
	catItems                  []map[string]any
	catAt                     int64
}{}

func jgDeviceID() string {
	jgState.Lock()
	defer jgState.Unlock()
	if jgState.device != "" {
		return jgState.device
	}
	hexID := randHex(16)
	b, _ := hex.DecodeString(hexID)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	h := hex.EncodeToString(b)
	jgState.device = fmt.Sprintf("%s-%s-%s-%s-%s", h[:8], h[8:12], h[12:16], h[16:20], h[20:])
	return jgState.device
}

func jgOrigin(base string) string {
	u, err := url.Parse(base)
	if err != nil {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func jgLogin(base string) (string, string, error) {
	origin := jgOrigin(base)
	body, _ := json.Marshal(map[string]any{
		"deviceId": "h5:" + jgDeviceID(), "channelCode": "", "attributionToken": "",
	})
	fr, err := srcFetch(base+"/auth/device", srcFetchOpts{
		Method: "POST", Body: body, Timeout: 20 * time.Second,
		Headers: map[string]string{
			"Content-Type": "application/json", "Accept": "application/json",
			"User-Agent": jgUA, "Origin": origin, "Referer": origin + "/",
		},
	})
	if err != nil {
		return "", "", err
	}
	if fr.Status < 200 || fr.Status >= 300 {
		return "", "", fmt.Errorf("授权失败 %d", fr.Status)
	}
	var payload map[string]any
	if json.Unmarshal(fr.Body, &payload) != nil {
		return "", "", fmt.Errorf("授权返回格式已变化")
	}
	data := asMap(payload["data"])
	token := srcStr(data["token"])
	if token == "" {
		token = srcStr(data["accessToken"])
	}
	if token == "" {
		token = srcStr(payload["token"])
	}
	if token == "" || len(token) > 8192 || !regexp.MustCompile(`^[\x21-\x7e]+$`).MatchString(token) {
		return "", "", fmt.Errorf("站点没有下发有效授权")
	}
	return token, origin, nil
}

func jgAPI(path string, retried bool) (any, error) {
	jgState.Lock()
	bases := append([]string{}, jgBases...)
	if jgState.base != "" {
		bases = []string{jgState.base}
		for _, b := range jgBases {
			if b != jgState.base {
				bases = append(bases, b)
			}
		}
	}
	jgState.Unlock()

	var lastErr error
	for _, base := range bases {
		jgState.Lock()
		token, site := jgState.token, jgState.site
		jgState.Unlock()
		if token == "" {
			t, s, err := jgLogin(base)
			if err != nil {
				lastErr = err
				continue
			}
			token, site = t, s
			jgState.Lock()
			jgState.token, jgState.site = token, site
			jgState.Unlock()
		} else if site == "" {
			site = jgOrigin(base)
			jgState.Lock()
			jgState.site = site
			jgState.Unlock()
		}
		headers := map[string]string{
			"Accept": "application/json, text/plain, */*", "Accept-Language": "zh-CN,zh;q=0.9",
			"User-Agent": jgUA, "Referer": site + "/", "Origin": site,
			"Authorization": "Bearer " + token,
		}
		fr, err := srcFetch(base+path, srcFetchOpts{Headers: headers, Timeout: 20 * time.Second})
		if err != nil {
			lastErr = err
			continue
		}
		if fr.Status == 401 && !retried {
			jgState.Lock()
			jgState.token = ""
			jgState.Unlock()
			return jgAPI(path, true)
		}
		if fr.Status < 200 || fr.Status >= 300 {
			lastErr = fmt.Errorf("源站返回 %d", fr.Status)
			continue
		}
		var payload any
		if json.Unmarshal(fr.Body, &payload) != nil {
			lastErr = fmt.Errorf("源站返回的不是 JSON")
			continue
		}
		jgState.Lock()
		jgState.base = base
		jgState.site = jgOrigin(base)
		jgState.Unlock()
		return payload, nil
	}
	msg := "全部线路无响应"
	if lastErr != nil {
		msg = lastErr.Error()
	}
	return nil, fmt.Errorf("禁果短剧线路暂不可用（%s）", msg)
}

func jgUnwrap(payload any) any {
	if m := asMap(payload); m != nil {
		if data, ok := m["data"]; ok {
			return data
		}
	}
	return payload
}

func jgRowsOf(data any) []any {
	if list := asSlice(data); list != nil {
		return list
	}
	m := asMap(data)
	for _, key := range []string{"dramas", "list", "items", "records"} {
		if list := asSlice(m[key]); list != nil {
			return list
		}
	}
	return nil
}

func jgCatalog() ([]any, error) {
	jgState.Lock()
	if jgState.catalog != nil && nowMs()-jgState.catalogAt < 10*60*1000 {
		rows := jgState.catalog
		jgState.Unlock()
		return rows, nil
	}
	jgState.Unlock()
	payload, err := jgAPI("/dramas?sort=latest&displayArea=HOME_FEED", false)
	if err != nil {
		return nil, err
	}
	rows := jgRowsOf(jgUnwrap(payload))
	if rows == nil {
		return nil, fmt.Errorf("目录格式已变化")
	}
	jgState.Lock()
	jgState.catalog = rows
	jgState.catalogAt = nowMs()
	jgState.Unlock()
	return rows, nil
}

func jgCover(value any) string {
	raw := strings.TrimSpace(srcStr(value))
	if raw == "" {
		return ""
	}
	if regexp.MustCompile(`(?i)^https?://`).MatchString(raw) {
		return raw
	}
	jgState.Lock()
	site := jgState.site
	jgState.Unlock()
	if strings.HasPrefix(raw, "/") {
		return site + raw
	}
	return site + "/" + raw
}

func jgCard(row map[string]any) map[string]any {
	episodes := int(srcNum(row["episodeCount"]))
	tags := []string{}
	for _, entry := range asSlice(row["tags"]) {
		name := srcStr(entry)
		if m := asMap(entry); m != nil {
			name = srcStr(m["name"])
		}
		if strings.TrimSpace(name) != "" {
			tags = append(tags, name)
		}
	}
	if len(tags) > 5 {
		tags = tags[:5]
	}
	if heat := srcNum(row["heat"]); heat >= 10000 {
		tags = append(tags, fmt.Sprintf("%.1f万热度", heat/10000))
	}
	if len(tags) > 5 {
		tags = tags[:5]
	}
	finished := strings.ToUpper(srcStr(row["filmType"])) == "COMPLETE" || row["completed"] == true
	label := ""
	if episodes > 0 {
		label = fmt.Sprintf("共 %d 集", episodes)
	}
	desc := srcStr(row["description"])
	if desc == "" {
		desc = srcStr(row["subtitle"])
	}
	status := ""
	if finished {
		status = "finished"
	}
	return srcCard(
		srcStr(row["id"]), srcTrunc(srcStr(row["title"]), 200), jgCover(row["coverUrl"]),
		srcTrunc(desc, 4000), "", label, "短剧", tags, status,
	)
}

const jgPageSize = 20

func jgSlice(rows []any, page int) map[string]any {
	start := (page - 1) * jgPageSize
	items := []map[string]any{}
	if start < len(rows) {
		end := start + jgPageSize
		if end > len(rows) {
			end = len(rows)
		}
		for _, entry := range rows[start:end] {
			if row := asMap(entry); row != nil {
				card := jgCard(row)
				if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
					items = append(items, card)
				}
			}
		}
	}
	return map[string]any{"items": items, "nextPage": srcNextPage(start+jgPageSize < len(rows), page)}
}

func jgCategories() ([]map[string]any, error) {
	jgState.Lock()
	if jgState.catItems != nil && nowMs()-jgState.catAt < 6*3600*1000 {
		items := jgState.catItems
		jgState.Unlock()
		return items, nil
	}
	jgState.Unlock()
	items := []map[string]any{{"id": "", "name": "全部"}, {"id": "latest", "name": "最新"}, {"id": "heat", "name": "最热"}}
	seen := map[string]bool{"": true, "latest": true, "new": true, "heat": true}
	push := func(id, name string) {
		label := srcTrunc(strings.TrimSpace(name), 24)
		if id == "" || label == "" || seen[id] {
			return
		}
		seen[id] = true
		items = append(items, map[string]any{"id": id, "name": label})
	}
	if payload, err := jgAPI("/top-navigation", false); err == nil {
		for _, entry := range asSlice(jgUnwrap(payload)) {
			row := asMap(entry)
			if row == nil || row["active"] == false || row["valid"] == false {
				continue
			}
			if strings.ToUpper(srcStr(row["targetType"])) == "SYSTEM" {
				continue
			}
			push("nav:"+trimNum(row["id"]), srcStr(row["frontendName"]))
		}
	}
	if payload, err := jgAPI("/filter-config", false); err == nil {
		for _, entry := range asSlice(jgUnwrap(payload)) {
			group := asMap(entry)
			if group == nil || group["active"] == false || group["frontendVisible"] == false {
				continue
			}
			for _, tagEntry := range asSlice(group["tags"]) {
				tag := asMap(tagEntry)
				if tag == nil || tag["active"] == false || tag["frontendVisible"] == false {
					continue
				}
				if len(items) >= 40 {
					break
				}
				push("tag:"+trimNum(tag["id"]), srcStr(tag["name"]))
			}
		}
	}
	jgState.Lock()
	jgState.catItems = items
	jgState.catAt = nowMs()
	jgState.Unlock()
	return items, nil
}

func jgList(query map[string]string, page int) (map[string]any, error) {
	params := url.Values{}
	params.Set("sort", "latest")
	for k, v := range query {
		if v != "" {
			params.Set(k, v)
		}
	}
	payload, err := jgAPI("/dramas?"+params.Encode(), false)
	if err != nil {
		return nil, err
	}
	rows := jgRowsOf(jgUnwrap(payload))
	if rows == nil {
		return nil, fmt.Errorf("目录格式已变化")
	}
	filtered := []any{}
	for _, entry := range rows {
		if row := asMap(entry); row != nil && srcStr(row["id"]) != "" && srcStr(row["title"]) != "" {
			filtered = append(filtered, entry)
		}
	}
	return jgSlice(filtered, page), nil
}

func jgHome() (map[string]any, error) {
	all, err := jgList(map[string]string{"displayArea": "HOME_FEED"}, 1)
	if err != nil {
		return nil, err
	}
	catalogRows, err := jgCatalog()
	if err != nil {
		return nil, err
	}
	sorted := append([]any{}, catalogRows...)
	sort.SliceStable(sorted, func(i, j int) bool {
		return srcNum(asMap(sorted[i])["heat"]) > srcNum(asMap(sorted[j])["heat"])
	})
	if len(sorted) > 20 {
		sorted = sorted[:20]
	}
	hot := []map[string]any{}
	for _, entry := range sorted {
		if row := asMap(entry); row != nil {
			card := jgCard(row)
			if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
				hot = append(hot, card)
			}
		}
	}
	newest := all["items"].([]map[string]any)
	recommend := hot
	if len(recommend) > 6 {
		recommend = recommend[:6]
	}
	newestTop := newest
	if len(newestTop) > 6 {
		newestTop = newestTop[:6]
	}
	payload := srcHomePayload(newest, recommend, newestTop, nil, all["nextPage"])
	payload["recommend"] = map[string]any{"items": srcCardsJSON(hot), "nextPage": nil}
	payload["newest"] = map[string]any{"items": srcCardsJSON(newest), "nextPage": all["nextPage"]}
	return payload, nil
}

func jgCategory(slug string, page int) (map[string]any, error) {
	switch {
	case slug == "":
		return jgList(map[string]string{"displayArea": "HOME_FEED"}, page)
	case slug == "latest" || slug == "new":
		return jgList(map[string]string{"sort": "latest"}, page)
	case slug == "heat":
		return jgList(map[string]string{"sort": "heat"}, page)
	}
	kind, id, found := strings.Cut(slug, ":")
	if found && kind == "nav" {
		return jgList(map[string]string{"navigationId": id}, page)
	}
	if found && kind == "tag" {
		return jgList(map[string]string{"tags": id}, page)
	}
	return jgList(map[string]string{}, page)
}

func jgDetail(id string) (*srcDetail, error) {
	if !regexp.MustCompile(`^\d+$`).MatchString(id) {
		return nil, fmt.Errorf("无效剧集")
	}
	payload, err := jgAPI("/dramas/"+url.PathEscape(id), false)
	if err != nil {
		return nil, err
	}
	data := asMap(jgUnwrap(payload))
	row := asMap(data["drama"])
	if row == nil {
		row = data
	}
	info := jgCard(row)
	if srcStr(info["id"]) == "" {
		return nil, fmt.Errorf("源站没有返回这部剧")
	}
	desc := srcStr(info["description"])
	if desc == "" && srcStr(data["description"]) != "" {
		desc = srcTrunc(srcStr(data["description"]), 4000)
	}
	jgState.Lock()
	site := jgState.site
	jgState.Unlock()
	episodes := []srcEpisode{}
	for _, entry := range asSlice(data["episodes"]) {
		item := asMap(entry)
		number := int(srcNum(item["number"]))
		if number == 0 || srcStr(item["id"]) == "" {
			continue
		}
		title := srcStr(item["title"])
		if title == "" {
			title = fmt.Sprintf("第 %d 集", number)
		}
		episodes = append(episodes, srcEpisode{
			Number: number, EpisodeID: srcStr(item["id"]), Title: title,
			URL: site + "/episode/" + srcStr(item["id"]),
		})
	}
	sort.Slice(episodes, func(i, j int) bool { return episodes[i].Number < episodes[j].Number })
	if len(episodes) == 0 {
		return nil, fmt.Errorf("这一部没有可播放的分集")
	}
	return &srcDetail{
		ID: id, Title: srcStr(info["title"]), Cover: srcStr(info["cover"]), Description: desc,
		Score: srcStr(info["score"]), Tags: info["tags"].([]string),
		EpisodeLabel: fmt.Sprintf("共 %d 集", len(episodes)), Episodes: episodes,
	}, nil
}

func jgEpisode(id string, number int) (*srcPlay, error) {
	info, err := jgDetail(id)
	if err != nil {
		return nil, err
	}
	var hit *srcEpisode
	for i := range info.Episodes {
		if info.Episodes[i].Number == number {
			hit = &info.Episodes[i]
		}
	}
	if hit == nil {
		return nil, fmt.Errorf("这一集不存在")
	}
	payload, err := jgAPI("/episodes/"+url.PathEscape(hit.EpisodeID)+"/play", false)
	if err != nil {
		return nil, err
	}
	data := asMap(jgUnwrap(payload))
	if allowance := asMap(data["allowance"]); allowance != nil && allowance["allowed"] == false {
		return nil, fmt.Errorf("这一集暂时无法观看")
	}
	playURL := srcStr(data["videoUrl"])
	if !regexp.MustCompile(`(?i)^https?://`).MatchString(playURL) {
		return nil, fmt.Errorf("源站没有给出播放地址")
	}
	jgState.Lock()
	site := jgState.site
	jgState.Unlock()
	return &srcPlay{URL: playURL, Referer: site + "/", Title: info.Title, Cover: info.Cover}, nil
}

func jgProvider() *srcProvider {
	return &srcProvider{
		id: "jinguoduanju", name: "禁果短剧", description: "推荐 · 分类短剧 · 在线搜索", content: "短剧",
		categories: jgCategories, home: jgHome, category: jgCategory,
		search: func(keyword string, page int) (map[string]any, error) {
			return jgList(map[string]string{"q": keyword}, page)
		},
		detail: jgDetail, episode: jgEpisode,
	}
}
