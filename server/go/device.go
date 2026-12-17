package main

import (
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
	if max > 0 && len(s) > max {
		s = s[:max]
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
		"model": d.Model, "brand": d.Brand, "platform": d.Platform, "appVersion": d.AppVersion,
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
		ID         string       `json:"id"`
		Name       string       `json:"name"`
		Model      string       `json:"model"`
		Brand      string       `json:"brand"`
		Platform   string       `json:"platform"`
		AppVersion string       `json:"appVersion"`
		LAN        any          `json:"lan"`
		Tasks      []deviceTask `json:"tasks"`
		Remotes    []any        `json:"remotes"`
	}
	if c.bodyJSON(&body) != nil || !deviceIDRE.MatchString(body.ID) {
		jsonErr(c, 400, "设备 ID 非法")
		return
	}
	var result map[string]any
	err := devicesStore.update(func(d *devicesData) error {
		if rev := d.Revoked[body.ID]; rev != nil && rev.UserID == c.User.ID {
			return errRevoked
		}
		existing := d.Devices[body.ID]
		name := cleanText(body.Name, 40)
		if name == "" {
			name = cleanText(body.Brand+" "+body.Model, 40)
			if strings.TrimSpace(name) == "" {
				name = "未命名设备"
			}
		}
		created := nowMs()
		if existing != nil {
			created = existing.CreatedAt
		}
		lan := body.LAN
		tasks := body.Tasks
		if existing != nil {
			if lan == nil {
				lan = existing.LAN
			}
			if tasks == nil {
				tasks = existing.Tasks
			}
		}
		// 换绑：清掉该设备旧的 pending 指令
		if existing != nil && existing.UserID != c.User.ID {
			pending := d.Commands[:0]
			for _, cmd := range d.Commands {
				if !(cmd.DeviceID == body.ID && cmd.Status == "pending") {
					pending = append(pending, cmd)
				}
			}
			d.Commands = pending
		}
		dev := &deviceRecord{
			ID: body.ID, UserID: c.User.ID, Username: c.User.Username, Name: name,
			Model: body.Model, Brand: body.Brand, Platform: body.Platform, AppVersion: body.AppVersion,
			CreatedAt: created, LastSeen: nowMs(), LAN: lan, Tasks: tasks, Remotes: body.Remotes,
		}
		if dev.Platform == "" {
			dev.Platform = "android"
		}
		if len(dev.Tasks) > 40 {
			dev.Tasks = dev.Tasks[:40]
		}
		d.Devices[body.ID] = dev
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
	// 同步 remotes 到 storages（best-effort）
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
				if cmd.UserID != c.User.ID {
					return errForbidden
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

func createCommand(d *devicesData, deviceID, userID, username string, payload map[string]any, typ string) (*commandRecord, error) {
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
		jsonErr(c, 400, "参数错误")
		return
	}
	if body.Episode < 1 || body.Episode > 999 {
		jsonErr(c, 400, "集数非法")
		return
	}
	source := body.Source
	if source == "" {
		source = "hongguo"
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
	if c.bodyJSON(&body) != nil || body.DeviceID == "" || len(body.Episodes) == 0 {
		jsonErr(c, 400, "参数错误")
		return
	}
	// 去重排序，限 1..999，最多 500
	seen := map[int]bool{}
	var eps []int
	for _, e := range body.Episodes {
		if e < 1 || e > 999 || seen[e] {
			continue
		}
		seen[e] = true
		episodes := append(eps, e)
		eps = episodes
	}
	if len(eps) > 500 {
		eps = eps[:500]
	}
	source := body.Source
	if source == "" {
		source = "hongguo"
	}
	payload := map[string]any{
		"source": source, "title": cleanText(body.Title, 120), "seriesId": body.SeriesID,
		"episodes": eps, "cover": cleanText(body.Cover, 500),
	}
	var cmd *commandRecord
	err := devicesStore.update(func(d *devicesData) error {
		if d.Devices[body.DeviceID] == nil {
			return nil
		}
		var e error
		cmd, e = createCommand(d, body.DeviceID, "admin", "admin", payload, "download")
		return e
	})
	if err == errTooManyPending {
		jsonErr(c, 429, "设备指令过多")
		return
	}
	if cmd == nil {
		jsonErr(c, 404, "设备不存在")
		return
	}
	jsonOK(c, map[string]any{"ok": true, "id": cmd.ID, "createdAt": cmd.CreatedAt})
}

func handleAdminAllDownloads(c *Ctx) {
	if !requireAdmin(c) {
		return
	}
	// 聚合后端下载任务（按 owner 分组）+ 设备上报 tasks
	type acc struct {
		ID       string           `json:"id"`
		Username string           `json:"username"`
		Role     string           `json:"role"`
		Items    []map[string]any `json:"items"`
	}
	byOwner := map[string]*acc{}
	for id, u := range usersStore.get() {
		byOwner[id] = &acc{ID: id, Username: u.Username, Role: u.Role, Items: []map[string]any{}}
	}
	downloadsStore.view(func(d *downloadsData) {
		for _, t := range d.Tasks {
			a := byOwner[t.Owner]
			if a == nil {
				a = &acc{ID: t.Owner, Username: t.Owner, Role: "", Items: []map[string]any{}}
				byOwner[t.Owner] = a
			}
			a.Items = append(a.Items, map[string]any{
				"id": "srv-" + t.ID, "title": t.Title, "cover": t.Cover, "source": t.Source,
				"sourceLabel": "服务端", "status": t.Status, "percent": t.Progress.Percent,
				"doneCount": doneCount(t), "totalCount": len(t.Episodes), "episodeCount": len(t.Episodes),
			})
		}
	})
	devicesStore.view(func(d *devicesData) {
		for _, dev := range d.Devices {
			a := byOwner[dev.UserID]
			if a == nil {
				a = &acc{ID: dev.UserID, Username: dev.Username, Role: "", Items: []map[string]any{}}
				byOwner[dev.UserID] = a
			}
			for _, task := range dev.Tasks {
				a.Items = append(a.Items, map[string]any{
					"id": "dev-" + task.ID, "title": task.Title, "cover": task.Cover, "source": "phone",
					"sourceLabel": dev.Name, "status": task.Status, "percent": task.Percent,
					"doneCount": task.DoneCount, "totalCount": task.TotalCount, "episodeCount": task.EpisodeCount,
				})
			}
		}
	})
	var accounts []*acc
	total := 0
	for _, a := range byOwner {
		if len(a.Items) == 0 {
			continue
		}
		accounts = append(accounts, a)
		total += len(a.Items)
	}
	jsonOK(c, map[string]any{"accounts": accounts, "total": total})
}

var _ = http.MethodGet
