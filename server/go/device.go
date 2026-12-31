package main

import (
	"encoding/json"
	"net/http"
	"regexp"
	"sort"
	"strings"
)

const (
	onlineMS            = 90_000
	commandTTLMS        = 24 * 3600 * 1000
	maxCommands         = 200
	maxPendingPerDevice = 12
)

var deviceIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

func cleanText(v any, max int) string {
	s := strings.Join(strings.Fields(toString(v)), " ")
	s = strings.TrimSpace(s)
	if max > 0 {
		if r := []rune(s); len(r) > max {
			s = string(r[:max])
		}
	}
	return s
}

func publicDevice(d *deviceRecord) map[string]any {
	tasks := d.Tasks
	if tasks == nil {
		tasks = []deviceTask{}
	}
	return map[string]any{
		"id": d.ID, "userId": d.UserID, "username": d.Username, "name": d.Name,
		"model": d.Model, "brand": d.Brand, "platform": d.Platform, "os": d.OS, "appVersion": d.AppVersion,
		"createdAt": d.CreatedAt, "lastSeen": d.LastSeen,
		"online": nowMs()-d.LastSeen < onlineMS, "lan": d.LAN, "tasks": tasks,
	}
}

func registerDeviceRoutes(r *router) {
	r.POST("/api/devices/register", handleDeviceRegister)
	r.POST("/api/devices/poll", handleDevicePoll)
	r.POST("/api/devices/ack", handleDeviceAck)
	r.GET("/api/devices", handleDeviceList)
	r.POST("/api/devices/rename", handleDeviceRename)
	r.DELETE("/api/devices/:id", handleDeviceDelete)
	r.POST("/api/devices/cast", handleDeviceCast)

	r.GET("/api/admin/devices", handleAdminDevices)
	r.POST("/api/admin/devices/rename", handleAdminDeviceRename)
	r.DELETE("/api/admin/devices/:id", handleAdminDeviceDelete)
	r.GET("/api/admin/device-tasks", handleAdminDeviceTasks)
	r.POST("/api/admin/device-tasks", handleAdminCreateDeviceTask)
	r.GET("/api/admin/all-downloads", handleAdminAllDownloads)
}

func handleDeviceRegister(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID         string          `json:"id"`
		Name       string          `json:"name"`
		Model      string          `json:"model"`
		Brand      string          `json:"brand"`
		Platform   string          `json:"platform"`
		OS         string          `json:"os"`
		AppVersion string          `json:"appVersion"`
		LAN        any             `json:"lan"`
		Tasks      []deviceTask    `json:"tasks"`
		Remotes    json.RawMessage `json:"remotes"`
	}
	if c.bodyJSON(&body) != nil || !deviceIDRE.MatchString(body.ID) {
		jsonErr(c, 400, "设备 ID 非法")
		return
	}
	var result map[string]any
	var devName string
	err := devicesStore.update(func(d *devicesData) error {
		if d.Devices == nil {
			d.Devices = map[string]*deviceRecord{}
		}
		if d.Revoked == nil {
			d.Revoked = map[string]*revokeRecord{}
		}
		if rev := d.Revoked[body.ID]; rev != nil && rev.UserID == c.User.ID {
			return errRevoked
		}
		existing := d.Devices[body.ID]
		brand := cleanText(body.Brand, 20)
		model := cleanText(body.Model, 40)
		name := cleanText(body.Name, 40)
		if name == "" {
			name = strings.TrimSpace(brand + " " + model)
			if name == "" {
				name = "未命名设备"
			}
		}
		created := nowMs()
		if existing != nil && existing.UserID == c.User.ID {
			created = existing.CreatedAt
		}
		// 心跳可能只带 lan 不带 tasks（省流量），缺省时沿用上一次上报的摘要
		var lan any
		if m := asMap(body.LAN); m != nil {
			lan = map[string]any{"url": cleanText(m["url"], 120), "token": cleanText(m["token"], 80)}
		} else if existing != nil {
			lan = existing.LAN
		}
		var tasks []deviceTask
		if body.Tasks != nil {
			for _, t := range body.Tasks {
				if len(tasks) >= 40 {
					break
				}
				eps := make([]int, 0, len(t.Episodes))
				for _, n := range t.Episodes {
					if n > 0 && n <= 10000 && len(eps) < 500 {
						eps = append(eps, n)
					}
				}
				tasks = append(tasks, deviceTask{
					ID: cleanText(t.ID, 80), Title: cleanText(t.Title, 120), Cover: cleanText(t.Cover, 300),
					Status: cleanText(t.Status, 24), Percent: t.Percent,
					DoneCount: t.DoneCount, TotalCount: t.TotalCount,
					EpisodeCount: t.EpisodeCount, Merged: t.Merged, Episodes: eps,
				})
			}
		} else if existing != nil {
			tasks = existing.Tasks
		}
		// 换绑：清掉该设备旧的 pending 指令，避免把新账号的内容下到旧任务里
		if existing != nil && existing.UserID != c.User.ID {
			pending := d.Commands[:0]
			for _, cmd := range d.Commands {
				if !(cmd.DeviceID == body.ID && cmd.Status == "pending") {
					pending = append(pending, cmd)
				}
			}
			d.Commands = pending
		}
		platform := cleanText(body.Platform, 20)
		if platform == "" {
			platform = "android"
		}
		dev := &deviceRecord{
			ID: body.ID, UserID: c.User.ID, Username: c.User.Username, Name: name,
			Model: model, Brand: brand, Platform: platform, OS: cleanText(body.OS, 20), AppVersion: cleanText(body.AppVersion, 24),
			CreatedAt: created, LastSeen: nowMs(), LAN: lan, Tasks: tasks,
			// Remotes 不落 devices.json：里面有存储口令，只同步进 storages 一份（原版同理）。
		}
		d.Devices[body.ID] = dev
		devName = name
		result = map[string]any{"device": publicDevice(dev), "pending": countPending(d, body.ID)}
		return nil
	})
	if err == errRevoked {
		writeJSON(c.W, 403, map[string]any{"error": "设备已被移除，请重新登录", "revoked": true})
		return
	}
	if err != nil {
		jsonErr(c, 500, "内部错误")
		return
	}
	// 手机把「远程服务器」配置随心跳带上来：同账号的电脑/WebUI 立刻就能选。
	// remotes 缺失（老客户端）不动存量；带了（含空数组）就整组替换这台设备的条目。
	if len(body.Remotes) > 0 {
		// remotes 不是数组时原版直接忽略，不能让整个心跳 400
		var remotes []any
		if json.Unmarshal(body.Remotes, &remotes) == nil && remotes != nil {
			syncDeviceStorages(body.ID, c.User.ID, devName, remotes)
		}
	}
	jsonOK(c, result)
}

var errRevoked = &deviceErr{"revoked"}

type deviceErr struct{ s string }

func (e *deviceErr) Error() string { return e.s }

func countPending(d *devicesData, deviceID string) int {
	n := 0
	for _, cmd := range d.Commands {
		if cmd.DeviceID == deviceID && cmd.Status == "pending" {
			n++
		}
	}
	return n
}

func handleDevicePoll(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID string `json:"id"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	var out map[string]any
	found := false
	err := devicesStore.update(func(d *devicesData) error {
		dev := d.Devices[body.ID]
		if dev == nil || dev.UserID != c.User.ID {
			return nil
		}
		found = true
		dev.LastSeen = nowMs()
		var cmds []map[string]any
		for _, cmd := range d.Commands {
			if cmd.DeviceID == body.ID && cmd.Status == "pending" {
				cmd.Status = "delivered"
				cmd.DeliveredAt = nowMs()
				cmd.UpdatedAt = nowMs()
				cmds = append(cmds, map[string]any{
					"id": cmd.ID, "type": cmd.Type, "payload": cmd.Payload, "createdAt": cmd.CreatedAt,
				})
			}
		}
		if cmds == nil {
			cmds = []map[string]any{}
		}
		out = map[string]any{"device": publicDevice(dev), "commands": cmds}
		return nil
	})
	if err != nil {
		jsonErr(c, 500, "内部错误")
		return
	}
	if !found {
		jsonErr(c, 404, "设备不存在")
		return
	}
	jsonOK(c, out)
}

func handleDeviceAck(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
		ID       string `json:"id"`
		OK       bool   `json:"ok"`
		Error    string `json:"error"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	var out map[string]any
	err := devicesStore.update(func(d *devicesData) error {
		for _, cmd := range d.Commands {
			if cmd.ID == body.ID && cmd.DeviceID == body.DeviceID {
				// 指令归属以设备主人为准。存量里管理台下发的指令 userId 写的是
				// 'admin'，设备拿账号 token 回执会被判无权（403）——那种存量指令
				// 只要设备确实归回执账号所有就放行，并顺手把归属修正过来。
				dev := d.Devices[body.DeviceID]
				ownsDevice := dev != nil && dev.UserID == c.User.ID
				if cmd.UserID != c.User.ID && !(cmd.UserID == "admin" && ownsDevice) {
					return errForbidden
				}
				if cmd.UserID == "admin" && ownsDevice {
					cmd.UserID = c.User.ID
					cmd.Username = c.User.Username
				}
				if body.OK {
					cmd.Status = "done"
				} else {
					cmd.Status = "failed"
				}
				cmd.Error = cleanText(body.Error, 200)
				cmd.UpdatedAt = nowMs()
				out = map[string]any{"id": cmd.ID, "status": cmd.Status}
				break
			}
		}
		return nil
	})
	if err == errForbidden {
		jsonErr(c, 403, "无权操作")
		return
	}
	if out == nil {
		jsonErr(c, 404, "指令不存在")
		return
	}
	jsonOK(c, out)
}

var errForbidden = &deviceErr{"forbidden"}

func listDevices(userID string) []map[string]any {
	var list []map[string]any
	devicesStore.view(func(d *devicesData) {
		for devID, dev := range d.Devices {
			if userID != "" && dev.UserID != userID {
				continue
			}
			list = append(list, publicDevice(dev))
			_ = devID
		}
	})
	sort.Slice(list, func(i, j int) bool {
		oi := list[i]["online"].(bool)
		oj := list[j]["online"].(bool)
		if oi != oj {
			return oi
		}
		return toInt64(list[i]["lastSeen"]) > toInt64(list[j]["lastSeen"])
	})
	if list == nil {
		list = []map[string]any{}
	}
	return list
}

func handleDeviceList(c *Ctx) {
	if !auth(c) {
		return
	}
	jsonOK(c, map[string]any{"devices": listDevices(c.User.ID)})
}

func handleDeviceRename(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if cleanText(body.Name, 24) == "" {
		jsonErr(c, 400, "设备名不能为空")
		return
	}
	var out map[string]any
	err := devicesStore.update(func(d *devicesData) error {
		if dev := d.Devices[body.ID]; dev != nil && dev.UserID == c.User.ID {
			dev.Name = cleanText(body.Name, 24)
			out = map[string]any{"device": publicDevice(dev)}
		}
		return nil
	})
	if err != nil || out == nil {
		jsonErr(c, 404, "设备不存在")
		return
	}
	jsonOK(c, out)
}

func handleDeviceDelete(c *Ctx) {
	if !auth(c) {
		return
	}
	id := c.param("id")
	code := c.query("code")
	if code == "" {
		var body struct {
			Code string `json:"code"`
		}
		_ = c.bodyJSON(&body)
		code = body.Code
	}
	if !verifyOTP(code) {
		jsonErr(c, 400, "动态码不正确")
		return
	}
	err := devicesStore.update(func(d *devicesData) error {
		dev := d.Devices[id]
		if dev == nil || dev.UserID != c.User.ID {
			return nil
		}
		revokeDevice(d, id, c.User.ID)
		return nil
	})
	if err != nil {
		jsonErr(c, 500, "内部错误")
		return
	}
	jsonOK(c, map[string]any{"ok": true})
}

func revokeDevice(d *devicesData, deviceID, userID string) {
	delete(d.Devices, deviceID)
	kept := d.Commands[:0]
	for _, cmd := range d.Commands {
		if cmd.DeviceID != deviceID {
			kept = append(kept, cmd)
		}
	}
	d.Commands = kept
	d.Revoked[deviceID] = &revokeRecord{UserID: userID, At: nowMs()}
}

var errDeviceNotFound = &deviceErr{"device not found"}

func createCommand(d *devicesData, deviceID, userID, username string, payload map[string]any, typ string) (*commandRecord, error) {
	dev := d.Devices[deviceID]
	if dev == nil {
		return nil, errDeviceNotFound
	}
	// 归属一律以设备主人为准（原版 deviceHub.createCommand 同理）：
	// 管理台代下发时传进来的 'admin' 不能写进指令，否则设备回执 403。
	userID, username = dev.UserID, dev.Username
	if typ != "cast" {
		typ = "download"
	}
	if countPending(d, deviceID) >= maxPendingPerDevice {
		return nil, errTooManyPending
	}
	if typ == "cast" {
		kept := d.Commands[:0]
		for _, cmd := range d.Commands {
			if !(cmd.DeviceID == deviceID && cmd.Type == "cast" && cmd.Status == "pending") {
				kept = append(kept, cmd)
			}
		}
		d.Commands = kept
	}
	now := nowMs()
	cmd := &commandRecord{
		ID: randHex(8), DeviceID: deviceID, UserID: userID, Username: username,
		Type: typ, Status: "pending", Payload: payload, CreatedAt: now, UpdatedAt: now,
	}
	d.Commands = append(d.Commands, cmd)
	pruneCommands(d)
	return cmd, nil
}

var errTooManyPending = &deviceErr{"too many pending"}

func pruneCommands(d *devicesData) {
	now := nowMs()
	kept := d.Commands[:0]
	for _, cmd := range d.Commands {
		if cmd.Status != "pending" && cmd.CreatedAt < now-commandTTLMS {
			continue
		}
		kept = append(kept, cmd)
	}
	d.Commands = kept
	if len(d.Commands) > maxCommands {
		d.Commands = d.Commands[len(d.Commands)-maxCommands:]
	}
}

func handleDeviceCast(c *Ctx) {
	if !auth(c) {
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
		SeriesID string `json:"seriesId"`
		Episode  int    `json:"episode"`
		Source   string `json:"source"`
		Title    string `json:"title"`
		Cover    string `json:"cover"`
		Position int64  `json:"position"`
		Duration int64  `json:"duration"`
	}
	if c.bodyJSON(&body) != nil || body.DeviceID == "" {
		jsonErr(c, 400, "请选择电视")
		return
	}
	if body.SeriesID == "" {
		jsonErr(c, 400, "缺少剧集 id")
		return
	}
	if body.Episode < 1 || body.Episode > 999 {
		jsonErr(c, 400, "集数不合法")
		return
	}
	source := "hongguo"
	if body.Source == "huangguo" {
		source = "huangguo"
	}
	if body.Position < 0 {
		body.Position = 0
	}
	if body.Position > 24*3600*1000 {
		body.Position = 24 * 3600 * 1000
	}
	if body.Duration < 0 {
		body.Duration = 0
	}
	if body.Duration > 24*3600*1000 {
		body.Duration = 24 * 3600 * 1000
	}
	payload := map[string]any{
		"source": source, "seriesId": body.SeriesID, "title": cleanText(body.Title, 120),
		"cover": cleanText(body.Cover, 500), "episode": body.Episode,
		"position": body.Position, "duration": body.Duration,
	}
	var cmd *commandRecord
	var devName string
	err := devicesStore.update(func(d *devicesData) error {
		dev := d.Devices[body.DeviceID]
		if dev == nil || dev.UserID != c.User.ID {
			return nil
		}
		if nowMs()-dev.LastSeen >= onlineMS {
			return errOffline
		}
		devName = dev.Name
		var e error
		cmd, e = createCommand(d, body.DeviceID, c.User.ID, c.User.Username, payload, "cast")
		return e
	})
	if err == errOffline {
		jsonErr(c, 409, "设备不在线")
		return
	}
	if err == errTooManyPending {
		jsonErr(c, 429, "设备指令过多")
		return
	}
	if cmd == nil {
		jsonErr(c, 404, "设备不存在")
		return
	}
	jsonOK(c, map[string]any{"ok": true, "id": cmd.ID, "device": devName})
}

var errOffline = &deviceErr{"offline"}

// ---------- admin ----------
func handleAdminDevices(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	jsonOK(c, map[string]any{"devices": listDevices(c.query("userId"))})
}

func handleAdminDeviceRename(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if cleanText(body.Name, 24) == "" {
		jsonErr(c, 400, "设备名不能为空")
		return
	}
	var out map[string]any
	_ = devicesStore.update(func(d *devicesData) error {
		if dev := d.Devices[body.ID]; dev != nil {
			dev.Name = cleanText(body.Name, 24)
			out = map[string]any{"device": publicDevice(dev)}
		}
		return nil
	})
	if out == nil {
		jsonErr(c, 404, "设备不存在")
		return
	}
	jsonOK(c, out)
}

func handleAdminDeviceDelete(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	id := c.param("id")
	code := c.query("code")
	if code == "" {
		var b struct {
			Code string `json:"code"`
		}
		_ = c.bodyJSON(&b)
		code = b.Code
	}
	if !verifyOTP(code) {
		jsonErr(c, 400, "动态码不正确")
		return
	}
	_ = devicesStore.update(func(d *devicesData) error {
		if dev := d.Devices[id]; dev != nil {
			revokeDevice(d, id, dev.UserID)
		}
		return nil
	})
	jsonOK(c, map[string]any{"ok": true})
}

func commandView(cmd *commandRecord) map[string]any {
	return map[string]any{
		"id": cmd.ID, "deviceId": cmd.DeviceID, "username": cmd.Username, "type": cmd.Type,
		"status": cmd.Status, "payload": cmd.Payload, "createdAt": cmd.CreatedAt,
		"updatedAt": cmd.UpdatedAt, "error": cmd.Error,
	}
}

func handleAdminDeviceTasks(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	deviceID := c.query("deviceId")
	var tasks []map[string]any
	devicesStore.view(func(d *devicesData) {
		for _, cmd := range d.Commands {
			if deviceID != "" && cmd.DeviceID != deviceID {
				continue
			}
			tasks = append(tasks, commandView(cmd))
		}
	})
	// 原版 commands()：最近 40 条、倒序（新的在前）
	if len(tasks) > 40 {
		tasks = tasks[len(tasks)-40:]
	}
	for i, j := 0, len(tasks)-1; i < j; i, j = i+1, j-1 {
		tasks[i], tasks[j] = tasks[j], tasks[i]
	}
	if tasks == nil {
		tasks = []map[string]any{}
	}
	jsonOK(c, map[string]any{"tasks": tasks})
}

func handleAdminCreateDeviceTask(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	var body struct {
		DeviceID string `json:"deviceId"`
		Title    string `json:"title"`
		SeriesID string `json:"seriesId"`
		Episodes []int  `json:"episodes"`
		Cover    string `json:"cover"`
		Source   string `json:"source"`
	}
	if c.bodyJSON(&body) != nil {
		jsonErr(c, 400, "参数错误")
		return
	}
	if body.DeviceID == "" {
		jsonErr(c, 400, "请选择设备")
		return
	}
	if body.SeriesID == "" {
		jsonErr(c, 400, "缺少剧集 id")
		return
	}
	seen := map[int]bool{}
	var eps []int
	for _, e := range body.Episodes {
		if e < 1 || e > 999 || seen[e] {
			continue
		}
		seen[e] = true
		eps = append(eps, e)
	}
	if len(eps) == 0 {
		jsonErr(c, 400, "请至少选择 1 集")
		return
	}
	if len(eps) > 500 {
		jsonErr(c, 400, "单次最多 500 集")
		return
	}
	sort.Ints(eps)
	source := "hongguo"
	if body.Source == "huangguo" {
		source = "huangguo"
	}
	payload := map[string]any{
		"source": source, "title": cleanText(body.Title, 120), "seriesId": body.SeriesID,
		"episodes": eps, "cover": cleanText(body.Cover, 500),
	}
	var cmd *commandRecord
	err := devicesStore.update(func(d *devicesData) error {
		var e error
		// 归属由 createCommand 按设备主人定（传 admin 只是占位，不会写进指令）
		cmd, e = createCommand(d, body.DeviceID, "admin", "admin", payload, "download")
		return e
	})
	if err == errTooManyPending {
		jsonErr(c, 429, "该设备待领取的指令过多，请稍后")
		return
	}
	if cmd == nil {
		jsonErr(c, 404, "设备不在线或未注册")
		return
	}
	jsonOK(c, map[string]any{"ok": true, "id": cmd.ID, "createdAt": cmd.CreatedAt})
}

// handleAdminAllDownloads 管理后台「各账号下载总览」：聚合后端 NAS 任务 +
// 各设备上报的本地下载，按账号分组，每条带来源角标（电脑/手机/服务器/NAS/电视）。
func handleAdminAllDownloads(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	type acc struct {
		ID       string           `json:"id"`
		Username string           `json:"username"`
		Role     string           `json:"role"`
		Items    []map[string]any `json:"items"`
	}
	byOwner := map[string]*acc{}
	ensure := func(key, username, role string) *acc {
		a := byOwner[key]
		if a == nil {
			a = &acc{ID: key, Username: username, Role: role, Items: []map[string]any{}}
			byOwner[key] = a
		}
		return a
	}
	users := usersStore.get()
	// 1) 后端下载任务：有 upload=传到 NAS/远程存储 -> NAS 角标；否则 -> 服务器角标
	downloadsStore.view(func(d *downloadsData) {
		for _, t := range d.Tasks {
			if t == nil {
				continue
			}
			owner := t.Owner
			if owner == "" {
				owner = "admin"
			}
			username, role := owner, "admin"
			if u := users[owner]; u != nil {
				username, role = u.Username, u.Role
			} else if owner == "admin" {
				username = "管理员"
			}
			a := ensure(owner, username, role)
			source, label := "server", "服务器"
			if t.Upload != nil {
				source, label = "nas", "NAS"
			}
			pub := publicTask(t)
			a.Items = append(a.Items, map[string]any{
				"id": "srv-" + t.ID, "title": t.Title, "cover": normalizeCover(t.Cover),
				"source": source, "sourceLabel": label, "status": t.Status,
				"percent": pub["percent"], "doneCount": pub["doneCount"],
				"totalCount": pub["totalCount"], "episodeCount": pub["episodeCount"],
			})
		}
	})
	// 2) 各设备上报的本地下载：platform -> 电脑 / 手机 / 电视
	plat := map[string][2]string{
		"desktop": {"desktop", "电脑"}, "windows": {"desktop", "电脑"},
		"mac": {"desktop", "电脑"}, "pc": {"desktop", "电脑"},
		"android": {"phone", "手机"}, "ios": {"phone", "手机"}, "tv": {"tv", "电视"},
	}
	devicesStore.view(func(d *devicesData) {
		for _, dev := range d.Devices {
			if dev == nil || len(dev.Tasks) == 0 {
				continue
			}
			key := dev.UserID
			if key == "" {
				key = "dev:" + dev.Username
			}
			username := dev.Username
			if username == "" {
				username = "未知账号"
			}
			a := ensure(key, username, "")
			p, ok := plat[dev.Platform]
			if !ok {
				p = [2]string{"phone", "手机"}
			}
			for _, task := range dev.Tasks {
				a.Items = append(a.Items, map[string]any{
					"id": "dev-" + dev.ID + "-" + task.ID, "title": task.Title, "cover": normalizeCover(task.Cover),
					"source": p[0], "sourceLabel": p[1], "status": task.Status, "percent": task.Percent,
					"doneCount": task.DoneCount, "totalCount": task.TotalCount, "episodeCount": task.EpisodeCount,
				})
			}
		}
	})
	accounts := []*acc{}
	total := 0
	for _, a := range byOwner {
		if len(a.Items) == 0 {
			continue
		}
		accounts = append(accounts, a)
		total += len(a.Items)
	}
	sort.Slice(accounts, func(i, j int) bool {
		if len(accounts[i].Items) != len(accounts[j].Items) {
			return len(accounts[i].Items) > len(accounts[j].Items)
		}
		return accounts[i].Username < accounts[j].Username
	})
	jsonOK(c, map[string]any{"accounts": accounts, "total": total})
}

var _ = http.MethodGet
