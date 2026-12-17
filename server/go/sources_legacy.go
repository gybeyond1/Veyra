package main

// 黄果旧版（cloudfront.js + legacy-core.js）与黄果 AI（huangguoai.js）的 Go 移植。

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

/* ================= legacy-core：旧版 App 接口协议 =================
 * 1. 参数 JSON 用 AES-128-CBC（parameterKey/parameterIV）加密，塞进 data 查询参数；
 * 2. 响应信封 data 是密文，前 12 字节随机前缀 + interfaceKey 派生 AES-256 key/iv；
 * 3. 自己拼设备号换访客 token，token 过期回 5005/5009。
 */

type legacyProtocol struct {
	InterfaceKey string `json:"interfaceKey"`
	ParamKey     string `json:"paramKey"`
	ParamIv      string `json:"paramIv"`
}

var legacyFallback = legacyProtocol{
	InterfaceKey: "65dc07d1b7915c6b2937432b091837a7",
	ParamKey:     "BxJand%xf5h3sycH",
	ParamIv:      "BxJand%xf5h3sycH",
}

func legacyEncryptParam(value any, key, iv string) string {
	plain, _ := json.Marshal(value)
	pad := 16 - len(plain)%16
	for i := 0; i < pad; i++ {
		plain = append(plain, byte(pad))
	}
	block, err := aes.NewCipher([]byte(key))
	if err != nil {
		return ""
	}
	out := make([]byte, len(plain))
	cipher.NewCBCEncrypter(block, []byte(iv)).CryptBlocks(out, plain)
	return base64.StdEncoding.EncodeToString(out)
}

func legacyDecryptResponse(dataString, interfaceKey string) ([]byte, error) {
	payload, err := base64.StdEncoding.DecodeString(strings.TrimSpace(dataString))
	if err != nil {
		return nil, err
	}
	if len(payload) < 12 {
		return nil, fmt.Errorf("响应密文过短")
	}
	prefix := payload[:12]
	mixed := append([]byte(interfaceKey), prefix...)
	half := len(mixed) >> 1
	seedFull := sha256.Sum256(mixed)
	seed := seedFull[8:24]
	left := append(append([]byte{}, seed...), mixed[:half]...)
	right := append(append([]byte{}, mixed[half:]...), seed...)
	h1 := sha256.Sum256(left)
	h2 := sha256.Sum256(right)
	key := append(append(append([]byte{}, h1[:8]...), h2[8:24]...), h1[24:]...)
	iv := append(append(append([]byte{}, h2[:4]...), h1[12:20]...), h2[28:]...)
	body := payload[12:]
	if len(body)%16 != 0 {
		return nil, fmt.Errorf("响应密文未对齐")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	out := make([]byte, len(body))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(out, body)
	if len(out) > 0 {
		if pad := int(out[len(out)-1]); pad > 0 && pad <= 16 && pad <= len(out) {
			out = out[:len(out)-pad]
		}
	}
	return out, nil
}

type legacyClient struct {
	key, name, front, cdn, ua string
	bases                     []string
	userAgent                 func(device string) string
	newDevice                 func() string

	mu         sync.Mutex
	loaded     bool
	token      string
	device     string
	protocol   *legacyProtocol
	protocolAt int64
	base       string
	refreshing bool
}

func (lc *legacyClient) cacheFile() string {
	return filepath.Join(cfg.DataDir, "legacy-"+lc.key+".json")
}

func (lc *legacyClient) loadSavedLocked() {
	if lc.loaded {
		return
	}
	lc.loaded = true
	var saved struct {
		legacyProtocol
		Device string `json:"device"`
		Base   string `json:"base"`
		At     int64  `json:"at"`
	}
	b, err := os.ReadFile(lc.cacheFile())
	if err != nil || json.Unmarshal(b, &saved) != nil {
		return
	}
	if saved.InterfaceKey == "" || saved.ParamKey == "" || saved.ParamIv == "" {
		return
	}
	if nowMs()-saved.At > 7*24*3600*1000 { // 密钥偶尔会被官方换掉，一周后强制重抓
		return
	}
	p := saved.legacyProtocol
	lc.protocol = &p
	lc.device = saved.Device
	lc.base = saved.Base
	lc.protocolAt = saved.At
}

func (lc *legacyClient) saveStateLocked() {
	if lc.protocol == nil {
		return
	}
	data := map[string]any{
		"interfaceKey": lc.protocol.InterfaceKey, "paramKey": lc.protocol.ParamKey,
		"paramIv": lc.protocol.ParamIv, "device": lc.device, "base": lc.base, "at": lc.protocolAt,
	}
	b, err := json.Marshal(data)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(lc.cacheFile()), 0o755)
	_ = os.WriteFile(lc.cacheFile(), b, 0o644)
}

// 抓一次官网脚本把新密钥捞回来；失败保持原值，绝不把能用的密钥冲掉
func (lc *legacyClient) refreshProtocol() {
	lc.mu.Lock()
	if lc.refreshing {
		lc.mu.Unlock()
		return
	}
	lc.refreshing = true
	lc.mu.Unlock()
	defer func() {
		lc.mu.Lock()
		lc.refreshing = false
		if lc.protocol == nil {
			p := legacyFallback
			lc.protocol = &p
			lc.protocolAt = nowMs()
		}
		lc.mu.Unlock()
	}()

	front := lc.front
	page, err := srcFetch(front+"/", srcFetchOpts{
		Headers: map[string]string{"Referer": front + "/"}, Timeout: 8 * time.Second, MaxBytes: 1 << 20,
	})
	if err != nil {
		return
	}
	m := regexp.MustCompile(`<script[^>]*type="module"[^>]*src="([^"]+)"`).FindSubmatch(page.Body)
	if m == nil {
		return
	}
	entryURL, err := url.Parse(string(m[1]))
	if err != nil {
		return
	}
	base, _ := url.Parse(front + "/")
	scriptRes, err := srcFetch(base.ResolveReference(entryURL).String(), srcFetchOpts{
		Headers: map[string]string{"Referer": front + "/"}, Timeout: 10 * time.Second, MaxBytes: 4 << 20,
	})
	if err != nil {
		return
	}
	script := string(scriptRes.Body)
	pick := func(name string) string {
		re := regexp.MustCompile(`["']` + name + `["']\s*[:,]\s*["']([^"'\\\r\n]+)["']`)
		if hit := re.FindStringSubmatch(script); hit != nil {
			return hit[1]
		}
		return ""
	}
	found := legacyProtocol{
		InterfaceKey: pick("interfaceKey"), ParamKey: pick("parameterKey"), ParamIv: pick("parameterIv"),
	}
	if found.InterfaceKey == "" || len(found.ParamKey) != 16 || len(found.ParamIv) != 16 {
		return
	}
	lc.mu.Lock()
	lc.protocol = &found
	lc.protocolAt = nowMs()
	lc.saveStateLocked()
	lc.mu.Unlock()
}

func (lc *legacyClient) protocolKeys(force bool) legacyProtocol {
	lc.mu.Lock()
	lc.loadSavedLocked()
	if force {
		lc.protocol = nil
		lc.protocolAt = 0
		lc.mu.Unlock()
		lc.refreshProtocol()
		lc.mu.Lock()
		defer lc.mu.Unlock()
		if lc.protocol == nil {
			return legacyFallback
		}
		return *lc.protocol
	}
	if lc.protocol != nil && nowMs()-lc.protocolAt < 24*3600*1000 {
		p := *lc.protocol
		lc.mu.Unlock()
		return p
	}
	if lc.protocol != nil {
		p := *lc.protocol
		lc.mu.Unlock()
		go lc.refreshProtocol()
		return p
	}
	p := legacyFallback
	lc.protocol = &p
	lc.protocolAt = nowMs()
	lc.mu.Unlock()
	go lc.refreshProtocol()
	return p
}

func (lc *legacyClient) uaHeader() string {
	lc.mu.Lock()
	device := lc.device
	lc.mu.Unlock()
	if device == "" {
		device = "00000000000000000000000000000"
	}
	return lc.userAgent(device)
}

func (lc *legacyClient) apiHeaders() map[string]string {
	headers := map[string]string{
		"Accept": "application/json", "temp": "test",
		"X-User-Agent": lc.uaHeader(), "User-Agent": lc.ua,
	}
	if lc.front != "" {
		headers["Origin"] = lc.front
		headers["Referer"] = lc.front + "/"
	}
	return headers
}

func (lc *legacyClient) basesOrdered() []string {
	lc.mu.Lock()
	saved := lc.base
	lc.mu.Unlock()
	list := append([]string{}, lc.bases...)
	if saved != "" {
		idx := -1
		for i, b := range list {
			if b == saved {
				idx = i
			}
		}
		if idx > 0 {
			list = append(list[:idx], list[idx+1:]...)
		}
		if idx != 0 {
			list = append([]string{saved}, list...)
		}
	}
	return list
}

func (lc *legacyClient) login(force bool) (string, error) {
	lc.mu.Lock()
	lc.loadSavedLocked()
	if lc.token != "" && !force {
		token := lc.token
		lc.mu.Unlock()
		return token, nil
	}
	if lc.device == "" {
		lc.device = lc.newDevice()
		lc.saveStateLocked()
	}
	device := lc.device
	lc.mu.Unlock()

	keys := lc.protocolKeys(force)
	var lastErr error
	for _, base := range lc.basesOrdered() {
		headers := lc.apiHeaders()
		headers["Content-Type"] = "application/json"
		body, _ := json.Marshal(map[string]any{
			"data": legacyEncryptParam(
				map[string]any{"devID": device, "sysType": "ios", "isAppStore": false},
				keys.ParamKey, keys.ParamIv),
		})
		fr, err := srcFetch(base+"/api/app/mine/login/h5", srcFetchOpts{
			Method: "POST", Headers: headers, Body: body, Timeout: 8 * time.Second,
		})
		if err != nil {
			lastErr = err
			continue
		}
		var envelope map[string]any
		if json.Unmarshal(fr.Body, &envelope) != nil {
			lastErr = fmt.Errorf("%s访客登录失败", lc.name)
			continue
		}
		data := envelope["data"]
		if s, ok := data.(string); ok {
			plain, derr := legacyDecryptResponse(s, keys.InterfaceKey)
			if derr != nil {
				lastErr = derr
				continue
			}
			var parsed any
			if json.Unmarshal(plain, &parsed) != nil {
				lastErr = fmt.Errorf("%s访客登录失败", lc.name)
				continue
			}
			data = parsed
		}
		dataMap := asMap(data)
		token := srcStr(dataMap["token"])
		if token == "" {
			token = srcStr(dataMap["accessToken"])
		}
		if token == "" {
			lastErr = fmt.Errorf("%s访客登录失败", lc.name)
			continue
		}
		lc.mu.Lock()
		lc.token = token
		lc.base = base
		lc.saveStateLocked()
		lc.mu.Unlock()
		return token, nil
	}
	if !force { // 内置那份密钥可能真被官方换了：重抓一次脚本再来
		return lc.login(true)
	}
	if lastErr != nil {
		return "", lastErr
	}
	return "", fmt.Errorf("%s访客登录失败", lc.name)
}

// 统一请求：参数加密进 data，响应按需解密，多域名轮换
func (lc *legacyClient) api(apiPath string, params map[string]any, retried bool) (any, error) {
	keys := lc.protocolKeys(false)
	token, err := lc.login(false)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for _, base := range lc.basesOrdered() {
		rawURL := base + apiPath
		if params != nil {
			sep := "?"
			if strings.Contains(rawURL, "?") {
				sep = "&"
			}
			rawURL += sep + "data=" + url.QueryEscape(legacyEncryptParam(params, keys.ParamKey, keys.ParamIv))
		}
		headers := lc.apiHeaders()
		headers["Authorization"] = token
		fr, err := srcFetch(rawURL, srcFetchOpts{Headers: headers, Timeout: 15 * time.Second})
		if err != nil {
			lastErr = err
			continue
		}
		var envelope map[string]any
		if json.Unmarshal(fr.Body, &envelope) != nil {
			lastErr = fmt.Errorf("%s返回 %d", lc.name, fr.Status)
			continue
		}
		code := strings.ReplaceAll(srcStr(envelope["code"]), `"`, "")
		if code != "" && code != "200" && code != "0" && code != "null" {
			if (code == "5005" || code == "5009") && !retried {
				lc.mu.Lock()
				lc.token = ""
				lc.mu.Unlock()
				return lc.api(apiPath, params, true)
			}
			msg := srcTrunc(srcStr(envelope["msg"]), 100)
			if msg == "" {
				msg = code
			}
			lastErr = fmt.Errorf("%s：%s", lc.name, msg)
			continue
		}
		data := envelope["data"]
		if s, ok := data.(string); ok && envelope["hash"] != nil {
			plain, derr := legacyDecryptResponse(s, keys.InterfaceKey)
			var parsed any
			if derr != nil || json.Unmarshal(plain, &parsed) != nil {
				if !retried {
					lc.mu.Lock()
					lc.token = ""
					lc.protocol = nil
					lc.mu.Unlock()
					return lc.api(apiPath, params, true)
				}
				lastErr = fmt.Errorf("%s响应解密失败", lc.name)
				continue
			}
			data = parsed
		}
		if data == nil {
			lastErr = fmt.Errorf("%s没有返回数据", lc.name)
			continue
		}
		lc.mu.Lock()
		if lc.base != base {
			lc.base = base
			lc.saveStateLocked()
		}
		lc.mu.Unlock()
		return data, nil
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, fmt.Errorf("%s请求失败", lc.name)
}

func (lc *legacyClient) playURL(videoURL string) (string, string, error) {
	token, err := lc.login(false)
	if err != nil {
		return "", "", err
	}
	lc.mu.Lock()
	base := lc.base
	lc.mu.Unlock()
	if base == "" {
		base = lc.bases[0]
	}
	query := url.Values{}
	query.Set("token", token)
	if lc.cdn != "" {
		query.Set("c", lc.cdn)
	}
	return base + "/api/app/vid/h5/m3u8/" + url.PathEscape(videoURL) + "?" + query.Encode(), lc.front + "/", nil
}

/* ================= 黄果旧版（cloudfront.js） ================= */

const (
	cfBase  = "https://dr6skssi3nxbk.cloudfront.net"
	cfFront = "https://d2pypzndaqisk.cloudfront.net"
	cfCDN   = "https://sjljsla.lkkwip.cn"
	cfUA    = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Mobile/15E148 Safari/604.1"
)

var cfClient = &legacyClient{
	key: "cloudfront", name: "黄果旧版", bases: []string{cfBase},
	front: cfFront, cdn: cfCDN, ua: cfUA,
	userAgent: func(device string) string {
		return "BuildID=com.abc.Butterfly;SysType=ios;DevID=" + device +
			";Ver=1.0.0;DevType=iPhone;DeviceBrand=APPLE;DeviceModel=iPhone;SystemName=iOS;SystemVersion=18.7;Terminal=1;IsH5=1;Sid=00000000000000000000000000000000"
	},
	newDevice: func() string {
		return strings.ToUpper(randHex(4)) + strconv.FormatInt(nowMs(), 10)
	},
}

func cfCoverURL(value any) string {
	raw := strings.TrimSpace(srcStr(value))
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "//") {
		return "https:" + raw
	}
	if regexp.MustCompile(`(?i)^https?://`).MatchString(raw) {
		return raw
	}
	path := strings.TrimLeft(raw, "/")
	if strings.HasPrefix(path, "upload") {
		return "https://pic.zdmhyg.cn/" + path
	}
	return "https://zzzznnn.lkkwip.cn/" + path
}

func cfCard(row map[string]any, tabName string) map[string]any {
	episodes := int(srcNum(row["totalEpisode"]))
	if episodes == 0 {
		episodes = int(srcNum(row["updateEpisode"]))
	}
	tags := []string{}
	if srcStr(row["anchor"]) != "" {
		tags = append(tags, srcTrunc(srcStr(row["anchor"]), 12))
	}
	for _, entry := range asSlice(row["tagNames"]) {
		if srcStr(entry) != "" && len(tags) < 3 {
			tags = append(tags, srcTrunc(srcStr(entry), 12))
		}
	}
	status := ""
	if int(srcNum(row["continueStatus"])) == 2 {
		status = "finished"
	}
	label := ""
	if episodes > 0 {
		if status == "finished" {
			label = fmt.Sprintf("全 %d 集", episodes)
		} else {
			label = fmt.Sprintf("更新至 %d 集", episodes)
		}
	}
	score := ""
	if srcNum(row["scoreExtra"]) > 0 {
		score = fmt.Sprintf("%.1f", srcNum(row["scoreExtra"]))
	}
	category := srcStr(row["categoryName"])
	if category == "" {
		category = tabName
	}
	if category == "" {
		category = "短剧"
	}
	cover := cfCoverURL(row["cover"])
	if srcStr(row["cover"]) == "" {
		cover = cfCoverURL(row["horizontalCover"])
	}
	if len(tags) > 4 {
		tags = tags[:4]
	}
	return srcCard(
		srcStr(row["id"]), srcTrunc(srcStr(row["title"]), 200), cover,
		srcTrunc(srcStr(row["summary"]), 4000), score, label,
		srcTrunc(category, 20), tags, status,
	)
}

func cfTabs() ([]map[string]any, error) {
	return srcCachedCats("cloudfront:tabs", 30*time.Minute, func() ([]map[string]any, error) {
		data, err := cfClient.api("/api/app/playlet-tab/all", nil, false)
		if err != nil {
			return nil, err
		}
		rows := asSlice(data)
		if rows == nil {
			rows = asSlice(asMap(data)["list"])
		}
		items := []map[string]any{}
		for _, entry := range rows {
			tab := asMap(entry)
			if tab == nil || srcStr(tab["id"]) == "" || srcStr(tab["name"]) == "" {
				continue
			}
			items = append(items, map[string]any{
				"id": srcStr(tab["id"]), "name": srcTrunc(srcStr(tab["name"]), 24),
			})
		}
		if len(items) == 0 {
			return nil, fmt.Errorf("黄果旧版没有返回可用分类")
		}
		return items, nil
	})
}

func cfTabPage(tabID string, page int) (map[string]any, error) {
	return srcCachedMap(fmt.Sprintf("cloudfront:tab:%s:%d", tabID, page), 3*time.Minute, func() (map[string]any, error) {
		data, err := cfClient.api("/api/app/playlet/home/tab/"+url.PathEscape(tabID), map[string]any{
			"pageNumber": page, "pageSize": 20, "tabSortType": "1",
		}, false)
		if err != nil {
			return nil, err
		}
		rows := asSlice(asMap(data)["list"])
		tabName := ""
		if tabs, terr := cfTabs(); terr == nil {
			for _, tab := range tabs {
				if srcStr(tab["id"]) == tabID {
					tabName = srcStr(tab["name"])
				}
			}
		}
		items := []map[string]any{}
		for _, entry := range rows {
			if row := asMap(entry); row != nil {
				card := cfCard(row, tabName)
				if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
					items = append(items, card)
				}
			}
		}
		return map[string]any{"items": items, "nextPage": srcNextPage(len(rows) >= 20, page)}, nil
	})
}

func cfHome() (map[string]any, error) {
	list, err := cfTabs()
	if err != nil {
		return nil, err
	}
	type out struct {
		data map[string]any
		err  error
	}
	firstCh, secondCh := make(chan out, 1), make(chan out, 1)
	go func() { d, e := cfTabPage(srcStr(list[0]["id"]), 1); firstCh <- out{d, e} }()
	go func() {
		if len(list) > 1 {
			d, e := cfTabPage(srcStr(list[1]["id"]), 1)
			if e != nil {
				d = map[string]any{"items": []map[string]any{}, "nextPage": nil}
				e = nil
			}
			secondCh <- out{d, e}
			return
		}
		secondCh <- out{map[string]any{"items": []map[string]any{}, "nextPage": nil}, nil}
	}()
	first, second := <-firstCh, <-secondCh
	if first.err != nil {
		return nil, first.err
	}
	firstItems := first.data["items"].([]map[string]any)
	secondItems := second.data["items"].([]map[string]any)
	recommend := firstItems
	if len(recommend) > 6 {
		recommend = recommend[:6]
	}
	newestTop := secondItems
	if len(newestTop) > 6 {
		newestTop = newestTop[:6]
	}
	payload := srcHomePayload(firstItems, recommend, newestTop, first.data["nextPage"], second.data["nextPage"])
	payload["recommend"] = map[string]any{"items": srcCardsJSON(firstItems), "nextPage": first.data["nextPage"]}
	payload["newest"] = map[string]any{"items": srcCardsJSON(secondItems), "nextPage": second.data["nextPage"]}
	return payload, nil
}

func cfCategory(slug string, page int) (map[string]any, error) {
	if slug != "" && slug != "new" && slug != "latest" {
		return cfTabPage(slug, page)
	}
	list, err := cfTabs()
	if err != nil {
		return nil, err
	}
	return cfTabPage(srcStr(list[0]["id"]), page)
}

func cfSearch(keyword string, page int) (map[string]any, error) {
	data, err := cfClient.api("/api/app/playlet/keyword/search", map[string]any{
		"keyword": keyword, "pageNumber": page, "pageSize": 20,
	}, false)
	if err != nil {
		return nil, err
	}
	rows := asSlice(asMap(data)["list"])
	items := []map[string]any{}
	for _, entry := range rows {
		if row := asMap(entry); row != nil {
			card := cfCard(row, "")
			if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
				items = append(items, card)
			}
		}
	}
	return map[string]any{"items": items, "nextPage": srcNextPage(len(rows) >= 20, page)}, nil
}

func cfDetail(id string) (*srcDetail, error) {
	if !regexp.MustCompile(`(?i)^[0-9a-f]{16,32}$`).MatchString(id) {
		return nil, fmt.Errorf("无效剧集")
	}
	data, err := cfClient.api("/api/app/playlet/detail/"+url.PathEscape(id), nil, false)
	if err != nil {
		return nil, err
	}
	row := asMap(data)
	info := cfCard(row, "")
	if srcStr(info["title"]) == "" {
		return nil, fmt.Errorf("黄果旧版没有返回这部剧")
	}
	rows := asSlice(row["chapters"])
	if len(rows) == 0 {
		extra, err := cfClient.api("/api/app/playlet-chapter/list/"+url.PathEscape(id), nil, false)
		if err != nil {
			return nil, err
		}
		rows = asSlice(extra)
		if rows == nil {
			rows = asSlice(asMap(extra)["list"])
		}
	}
	episodes := []srcEpisode{}
	for i, entry := range rows {
		ep := asMap(entry)
		if ep == nil {
			continue
		}
		number := int(srcNum(ep["currentEpisode"]))
		if number == 0 {
			number = i + 1
		}
		episodeID := srcStr(ep["id"])
		if episodeID == "" {
			episodeID = strconv.Itoa(number)
		}
		title := srcStr(ep["title"])
		if title == "" {
			title = fmt.Sprintf("第 %d 集", number)
		}
		episodes = append(episodes, srcEpisode{
			Number: number, EpisodeID: episodeID, Title: title,
			VideoURL: srcStr(ep["videoUrl"]),
			URL:      fmt.Sprintf("%s/video/%s/%d", cfFront, id, number),
		})
	}
	sort.Slice(episodes, func(i, j int) bool { return episodes[i].Number < episodes[j].Number })
	if len(episodes) == 0 {
		return nil, fmt.Errorf("这一部没有可播放的分集")
	}
	return &srcDetail{
		ID: id, Title: srcStr(info["title"]), Cover: srcStr(info["cover"]),
		Description: srcStr(info["description"]), Score: srcStr(info["score"]),
		Tags: info["tags"].([]string), EpisodeLabel: fmt.Sprintf("共 %d 集", len(episodes)),
		Episodes: episodes,
	}, nil
}

func cfEpisode(id string, number int) (*srcPlay, error) {
	info, err := cfDetail(id)
	if err != nil {
		return nil, err
	}
	var hit *srcEpisode
	for i := range info.Episodes {
		if info.Episodes[i].Number == number {
			hit = &info.Episodes[i]
		}
	}
	if hit == nil || hit.VideoURL == "" {
		return nil, fmt.Errorf("这一集没有可用的播放地址")
	}
	playURL, referer, err := cfClient.playURL(hit.VideoURL)
	if err != nil {
		return nil, err
	}
	return &srcPlay{URL: playURL, Referer: referer, Title: info.Title, Cover: info.Cover}, nil
}

func cfProvider() *srcProvider {
	return &srcProvider{
		id: "cloudfront", name: "黄果旧版", description: "旧 API 剧库 · 分类与搜索", content: "短剧",
		categories: cfTabs, home: cfHome, category: cfCategory,
		search: cfSearch, detail: cfDetail, episode: cfEpisode,
	}
}

/* ================= 黄果 AI（huangguoai.js） =================
 * 主域名常年被墙，按镜像列表并行探活、谁快用谁；请求走 backendProxy
 * （管理台代理参与探活/取数），无代理时 curl 出境。
 */

var hgaiMirrors = []string{"https://huangguoai.io", "https://huangguodrama.io"}

var hgaiCategoriesList = []map[string]any{
	{"id": "ai-duanju", "name": "AI 短剧"},
	{"id": "ai-manju", "name": "AI 漫剧"},
}

var hgaiState = struct {
	sync.Mutex
	base string
	dead map[string]bool
}{dead: map[string]bool{}}

func hgaiJSONAt(base, path string, method string, body any, timeout time.Duration) (any, error) {
	if method == "" {
		method = "GET"
	}
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	headers := map[string]string{
		"User-Agent": srcUA, "Accept": "application/json",
		"Referer": base + "/", "Origin": base,
	}
	var rawBody []byte
	if method == "POST" {
		headers["Content-Type"] = "application/json"
		if body == nil {
			body = map[string]any{}
		}
		rawBody, _ = json.Marshal(body)
	}
	fr, err := srcFetch(base+path, srcFetchOpts{
		Method: method, Headers: headers, Body: rawBody, Timeout: timeout, BackendProxy: true,
	})
	if err != nil {
		return nil, err
	}
	if fr.Status < 200 || fr.Status >= 300 {
		return nil, fmt.Errorf("站点返回 %d", fr.Status)
	}
	var envelope map[string]any
	if json.Unmarshal(fr.Body, &envelope) != nil {
		return nil, fmt.Errorf("站点返回格式异常")
	}
	if srcStr(envelope["status"]) != "1" {
		msg := srcTrunc(srcStr(envelope["msg"]), 120)
		if msg == "" {
			msg = "接口没有返回数据"
		}
		return nil, fmt.Errorf("%s", msg)
	}
	return envelope["data"], nil
}

func hgaiEnsureBase() (string, error) {
	hgaiState.Lock()
	if hgaiState.base != "" {
		base := hgaiState.base
		hgaiState.Unlock()
		return base, nil
	}
	pool := []string{}
	for _, base := range hgaiMirrors {
		if !hgaiState.dead[base] {
			pool = append(pool, base)
		}
	}
	if len(pool) == 0 { // 全都标死过一轮：清空重来
		hgaiState.dead = map[string]bool{}
		pool = append(pool, hgaiMirrors...)
	}
	hgaiState.Unlock()

	type result struct {
		base string
		err  error
	}
	ch := make(chan result, len(pool))
	for _, base := range pool {
		go func(base string) {
			_, err := hgaiJSONAt(base, "/api/videos?page=1&size=1", "GET", nil, 12*time.Second)
			ch <- result{base, err}
		}(base)
	}
	reasons := []string{}
	for range pool {
		r := <-ch
		if r.err == nil {
			hgaiState.Lock()
			hgaiState.base = r.base
			hgaiState.Unlock()
			return r.base, nil
		}
		reasons = append(reasons, r.err.Error())
	}
	return "", fmt.Errorf("黄果线路都不通（%s）", srcTrunc(strings.Join(reasons, "；"), 160))
}

func hgaiEdge(path, method string, body any) (any, error) {
	var lastErr error
	for round := 0; round < 2; round++ {
		base, err := hgaiEnsureBase()
		if err != nil {
			return nil, err
		}
		data, err := hgaiJSONAt(base, path, method, body, 0)
		if err == nil {
			return data, nil
		}
		lastErr = err
		hgaiState.Lock()
		hgaiState.dead[base] = true
		hgaiState.base = ""
		hgaiState.Unlock()
	}
	msg := "镜像无响应"
	if lastErr != nil {
		msg = lastErr.Error()
	}
	return nil, fmt.Errorf("黄果线路暂不可用（%s）", msg)
}

func hgaiAbsolute(value any) string {
	raw := strings.TrimSpace(srcStr(value))
	if raw == "" {
		return ""
	}
	if regexp.MustCompile(`(?i)^https?://`).MatchString(raw) {
		return raw
	}
	hgaiState.Lock()
	base := hgaiState.base
	hgaiState.Unlock()
	if base == "" {
		return raw
	}
	if strings.HasPrefix(raw, "/") {
		return base + raw
	}
	return base + "/" + raw
}

func hgaiCard(row map[string]any, category string) map[string]any {
	episodes := int(srcNum(row["total_episodes"]))
	if episodes == 0 {
		episodes = int(srcNum(row["episode_count"]))
	}
	tags := []string{}
	for _, entry := range asSlice(row["tags"]) {
		if s, ok := entry.(string); ok && strings.TrimSpace(s) != "" {
			tags = append(tags, s)
		}
	}
	if len(tags) > 4 {
		tags = tags[:4]
	}
	if hot := srcNum(row["hot"]); hot >= 10000 {
		tags = append(tags, fmt.Sprintf("%.1f万热度", hot/10000))
	}
	if len(tags) > 5 {
		tags = tags[:5]
	}
	finished := row["is_finished"] == true || srcStr(row["is_finished"]) == "true" || srcStr(row["is_finished"]) == "1"
	label := ""
	if episodes > 0 {
		if finished {
			label = fmt.Sprintf("全 %d 集", episodes)
		} else {
			label = fmt.Sprintf("更新至 %d 集", episodes)
		}
	}
	id := srcStr(row["id"])
	if id == "" {
		id = srcStr(row["video_id"]) // 排行榜返回的是 video_id
	}
	if category == "" {
		category = "AI 短剧"
	}
	score := ""
	if srcNum(row["score"]) > 0 {
		score = fmt.Sprintf("%.1f", srcNum(row["score"]))
	}
	status := "ongoing"
	if finished {
		status = "finished"
	}
	return srcCard(
		id, srcTrunc(srcStr(row["title"]), 200), hgaiAbsolute(row["cover"]),
		srcTrunc(srcStr(row["description"]), 4000), score, label,
		srcTrunc(category, 20), tags, status,
	)
}

func hgaiRowsOf(data any) []any {
	if list := asSlice(data); list != nil {
		return list
	}
	m := asMap(data)
	if list := asSlice(m["items"]); list != nil {
		return list
	}
	if list := asSlice(m["list"]); list != nil {
		return list
	}
	return nil
}

func hgaiList(path string, page, size int, category string) (map[string]any, error) {
	data, err := hgaiEdge(path, "GET", nil)
	if err != nil {
		return nil, err
	}
	items := []map[string]any{}
	for _, entry := range hgaiRowsOf(data) {
		if row := asMap(entry); row != nil {
			card := hgaiCard(row, category)
			if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
				items = append(items, card)
			}
		}
	}
	pagination := asMap(asMap(data)["pagination"])
	total := int(srcNum(pagination["total"]))
	if total == 0 {
		total = int(srcNum(pagination["count"]))
	}
	pages := int(srcNum(pagination["pages"]))
	var next any
	if pages > 0 {
		next = srcNextPage(page < pages, page)
	} else if len(hgaiRowsOf(data)) >= size {
		next = page + 1
	} else if total > 0 {
		next = srcNextPage(page*size < total, page)
	}
	return map[string]any{"items": items, "nextPage": next}, nil
}

func hgaiCategories() ([]map[string]any, error) {
	items := []map[string]any{
		{"id": "", "name": "全部"}, {"id": "new", "name": "最新"}, {"id": "hot", "name": "热门榜"},
	}
	return append(items, hgaiCategoriesList...), nil
}

func hgaiHome() (map[string]any, error) {
	type feedOut struct {
		data map[string]any
		err  error
	}
	feedCh := make(chan feedOut, 1)
	rankCh := make(chan feedOut, 1)
	go func() {
		data, err := hgaiList("/api/videos?page=1&size=20", 1, 20, "AI 短剧")
		feedCh <- feedOut{data, err}
	}()
	go func() {
		data, err := hgaiEdge("/api/ranks/hot", "GET", nil)
		if err != nil {
			rankCh <- feedOut{nil, err}
			return
		}
		hot := []map[string]any{}
		for _, entry := range hgaiRowsOf(data) {
			if row := asMap(entry); row != nil {
				card := hgaiCard(row, srcStr(row["cate_name"]))
				if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
					hot = append(hot, card)
				}
			}
		}
		rankCh <- feedOut{map[string]any{"items": hot}, nil}
	}()
	feed, ranks := <-feedCh, <-rankCh
	feedItems := []map[string]any{}
	var feedNext any
	if feed.err == nil {
		feedItems = feed.data["items"].([]map[string]any)
		feedNext = feed.data["nextPage"]
	}
	hot := []map[string]any{}
	if ranks.err == nil {
		hot = ranks.data["items"].([]map[string]any)
	}
	if len(feedItems) == 0 && len(hot) == 0 {
		cause := feed.err
		if cause == nil {
			cause = ranks.err
		}
		msg := "站点没有返回条目"
		if cause != nil {
			msg = cause.Error()
		}
		return nil, fmt.Errorf("黄果 AI 取不到内容：%s", msg)
	}
	recommendSrc := hot
	if len(recommendSrc) == 0 {
		recommendSrc = feedItems
	}
	recommend := recommendSrc
	if len(recommend) > 6 {
		recommend = recommend[:6]
	}
	newestTop := feedItems
	if len(newestTop) > 6 {
		newestTop = newestTop[:6]
	}
	payload := srcHomePayload(feedItems, recommend, newestTop, nil, feedNext)
	payload["recommend"] = map[string]any{"items": srcCardsJSON(recommendSrc), "nextPage": nil}
	payload["newest"] = map[string]any{"items": srcCardsJSON(feedItems), "nextPage": feedNext}
	return payload, nil
}

func hgaiCategory(slug string, page int) (map[string]any, error) {
	if slug == "" || slug == "new" || slug == "latest" {
		return hgaiList(fmt.Sprintf("/api/videos?page=%d&size=24", page), page, 24, "AI 短剧")
	}
	if slug == "hot" {
		data, err := hgaiEdge("/api/ranks/hot", "GET", nil)
		if err != nil {
			return nil, err
		}
		items := []map[string]any{}
		for _, entry := range hgaiRowsOf(data) {
			if row := asMap(entry); row != nil {
				card := hgaiCard(row, srcStr(row["cate_name"]))
				if srcStr(card["id"]) != "" && srcStr(card["title"]) != "" {
					items = append(items, card)
				}
			}
		}
		return map[string]any{"items": items, "nextPage": nil}, nil
	}
	name := ""
	for _, cat := range hgaiCategoriesList {
		if srcStr(cat["id"]) == slug {
			name = srcStr(cat["name"])
		}
	}
	return hgaiList(fmt.Sprintf("/api/videos/category/%s?sort=hot&page=%d&size=24", url.PathEscape(slug), page), page, 24, name)
}

func hgaiDetail(id string) (*srcDetail, error) {
	key := strings.Trim(id, "/")
	key = strings.TrimPrefix(key, "detail/")
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`).MatchString(key) {
		return nil, fmt.Errorf("无效剧集")
	}
	return srcCachedDetail("huangguoai:detail-cache:"+key, 3*time.Minute, func() (*srcDetail, error) {
		data, err := hgaiEdge("/api/videos/"+url.PathEscape(key), "GET", nil)
		if err != nil {
			return nil, err
		}
		row := asMap(data)
		breadcrumb := ""
		if crumbs := asSlice(row["breadcrumb"]); len(crumbs) > 0 {
			breadcrumb = srcStr(asMap(crumbs[0])["name"])
		}
		info := hgaiCard(row, breadcrumb)
		if srcStr(info["id"]) == "" {
			return nil, fmt.Errorf("黄果 AI 没有返回这部剧")
		}
		hgaiState.Lock()
		base := hgaiState.base
		hgaiState.Unlock()
		episodes := []srcEpisode{}
		for _, entry := range asSlice(row["episodes"]) {
			ep := asMap(entry)
			number := int(srcNum(ep["ep_num"]))
			if number == 0 {
				continue
			}
			title := srcStr(ep["title"])
			if title == "" {
				title = fmt.Sprintf("第 %d 集", number)
			}
			episodes = append(episodes, srcEpisode{
				Number: number, Title: title,
				URL: fmt.Sprintf("%s/video/%s/ep-%d/", base, srcStr(info["id"]), number),
			})
		}
		if len(episodes) == 0 {
			episodes = append(episodes, srcEpisode{
				Number: 1, Title: srcStr(info["title"]),
				URL: fmt.Sprintf("%s/video/%s/ep-1/", base, srcStr(info["id"])),
			})
		}
		sort.Slice(episodes, func(i, j int) bool { return episodes[i].Number < episodes[j].Number })
		return &srcDetail{
			ID: srcStr(info["id"]), Title: srcStr(info["title"]), Cover: srcStr(info["cover"]),
			Description: srcStr(info["description"]), Score: srcStr(info["score"]),
			Tags: info["tags"].([]string), EpisodeLabel: fmt.Sprintf("共 %d 集", len(episodes)),
			Episodes: episodes,
		}, nil
	})
}

func hgaiEpisode(id string, number int) (*srcPlay, error) {
	info, err := hgaiDetail(id)
	if err != nil {
		return nil, err
	}
	found := false
	for _, ep := range info.Episodes {
		if ep.Number == number {
			found = true
		}
	}
	if !found {
		return nil, fmt.Errorf("这一集不存在")
	}
	data, err := hgaiEdge(fmt.Sprintf("/api/videos/%s/episodes/%d/playback", url.PathEscape(info.ID), number), "POST", map[string]any{})
	if err != nil {
		return nil, err
	}
	row := asMap(data)
	streams := asMap(row["streams"])
	playURL := hgaiAbsolute(streams["main"])
	if playURL == "" {
		playURL = hgaiAbsolute(streams["hevc"])
	}
	if playURL == "" {
		playURL = hgaiAbsolute(row["video_url"])
	}
	if playURL == "" {
		playURL = hgaiAbsolute(row["video_url_hevc"])
	}
	if !regexp.MustCompile(`(?i)^https?://`).MatchString(playURL) {
		return nil, fmt.Errorf("黄果没有给出播放地址")
	}
	hgaiState.Lock()
	base := hgaiState.base
	hgaiState.Unlock()
	return &srcPlay{
		URL: playURL, Referer: fmt.Sprintf("%s/video/%s/", base, info.ID),
		Title: info.Title, Cover: info.Cover,
	}, nil
}

func hgaiProvider() *srcProvider {
	return &srcProvider{
		id: "huangguoai", name: "黄果 AI", description: "AI 短剧 · 漫剧 · 换脸 · 热门榜", content: "AI 短剧",
		categories: hgaiCategories,
		home:       hgaiHome,
		category:   hgaiCategory,
		search: func(keyword string, page int) (map[string]any, error) {
			return hgaiList(fmt.Sprintf("/api/search?q=%s&page=%d&size=20", url.QueryEscape(keyword), page), page, 20, "AI 短剧")
		},
		detail: hgaiDetail, episode: hgaiEpisode,
		// 播放地址带十几秒有效的签名，根地址失效时媒体代理靠它重新要一次
		refresh: hgaiEpisode,
	}
}
