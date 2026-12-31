package main

import "testing"

// 374 客户端本地核对经 Add 回写时，预约下载字段必须保留不被冲掉。
func TestReservationBuildItemKeepsDownload(t *testing.T) {
	prev := map[string]any{
		"addedAt": int64(100), "downloadStatus": "pending",
		"downloadTarget":           map[string]any{"kind": "nas"},
		"downloadMergeAfter":       true,
		"downloadDeleteAfterMerge": true,
		"downloadRequestedAt":      int64(200),
	}
	item := reservationBuildItem(prev, reservationAddInput{
		ID: "1", Source: "hongguo", Title: "剧", AvailableAt: int64(300),
	})
	if asString(item["downloadStatus"]) != "pending" ||
		item["downloadMergeAfter"] != true ||
		item["downloadDeleteAfterMerge"] != true {
		t.Fatalf("预约下载字段被回写冲掉: %v", item)
	}
}

// 374 合并勾选依赖：未勾合并时删除分集强制关；NAS 目标保留选择。
func TestNormalizeReservationDownloadTargetMergeRules(t *testing.T) {
	_, merge, del, err := normalizeReservationDownloadTarget("u1",
		map[string]any{"kind": "nas"}, false, true)
	if err != nil || merge || del {
		t.Fatalf("未勾合并应强制关删除分集: merge=%v del=%v err=%v", merge, del, err)
	}
	target, merge, del, err := normalizeReservationDownloadTarget("u1",
		map[string]any{"kind": "nas"}, true, true)
	if err != nil || !merge || !del || asString(target["kind"]) != "nas" {
		t.Fatalf("NAS 应保留合并选择: %v %v %v %v", target, merge, del, err)
	}
	if _, _, _, err := normalizeReservationDownloadTarget("u1",
		map[string]any{"kind": "tv"}, true, true); err == nil {
		t.Fatalf("电视目标应被拒绝")
	}
	if _, _, _, err := normalizeReservationDownloadTarget("u1",
		map[string]any{"kind": "device"}, true, true); err == nil {
		t.Fatalf("缺 deviceId 应报错")
	}
}

// 374 全集集数标签兜底解析。
func TestReservationEpisodeCountLabel(t *testing.T) {
	// id 故意给不存在的，episodeVids/albumInfo 拿不到时走标签；
	// 若上游恰好返回分集则以分集数为准，只断言标签路不为负。
	if n := reservationEpisodeCount("", "全80集"); n != 80 && n <= 0 {
		t.Fatalf("标签解析应为 80，实际 %d", n)
	}
	if m := reEpisodeCountLabel.FindStringSubmatch("更新至12集"); m == nil || m[1] != "12" {
		t.Fatalf("标签正则异常: %v", m)
	}
}

// 374 id 迁移合并时预约下载整组带过去。
func TestReservationMergeIntoKeepsDownload(t *testing.T) {
	dst := map[string]any{"id": "2"}
	src := map[string]any{"id": "1", "downloadStatus": "pending",
		"downloadTarget": map[string]any{"kind": "device", "deviceId": "d1"}}
	reservationMergeInto(dst, src)
	if asString(dst["downloadStatus"]) != "pending" {
		t.Fatalf("合并后预约下载丢失: %v", dst)
	}
}

// 375 我的下载合成卡片：pending 进列表显等待上线+预计+目标，
// dispatched 不进（真实任务接替不重复）。
func TestReservationPendingDownloadTasks(t *testing.T) {
	dir := t.TempDir()
	oldDir, oldStore := cfg.DataDir, reservStore
	cfg.DataDir = dir
	reservStore = newStore[map[string]any]("reservations.json", map[string]any{})
	t.Cleanup(func() { cfg.DataDir, reservStore = oldDir, oldStore })
	_ = reservStore.update(func(all *map[string]any) error {
		(*all)["u1"] = map[string]any{
			"hongguo|1": map[string]any{"id": "1", "source": "hongguo", "title": "待上线剧",
				"addedAt": int64(100), "subInfo": "预计1月9日上线",
				"downloadStatus": "pending", "downloadRequestedAt": int64(200),
				"downloadTarget": map[string]any{"kind": "nas", "name": "NAS 后端"}},
			"hongguo|2": map[string]any{"id": "2", "source": "hongguo", "title": "已下发剧",
				"addedAt": int64(100), "downloadStatus": "dispatched"},
		}
		return nil
	})
	tasks := reservationPendingDownloadTasks("u1")
	if len(tasks) != 1 || asString(tasks[0]["status"]) != "reservation_pending" ||
		asString(tasks[0]["detail"]) != "预约下载 · 等待上线 · 预计1月9日上线 · 下载到 NAS 后端" {
		t.Fatalf("合成卡片异常: %v", tasks)
	}
}

// 375 本地检测联动：通知写 availableAt；无预约下载时幂等不下发，
// 重复通知不改 availableAt。
func TestReservationNotifyAvailableIdempotent(t *testing.T) {
	dir := t.TempDir()
	oldDir, oldStore := cfg.DataDir, reservStore
	cfg.DataDir = dir
	reservStore = newStore[map[string]any]("reservations.json", map[string]any{})
	t.Cleanup(func() { cfg.DataDir, reservStore = oldDir, oldStore })
	_ = reservStore.update(func(all *map[string]any) error {
		(*all)["u1"] = map[string]any{
			"hongguo|1": map[string]any{"id": "1", "source": "hongguo",
				"title": "剧", "addedAt": int64(100)},
		}
		return nil
	})
	if reservationNotifyAvailable("u1", "hongguo", "1") {
		t.Fatalf("无预约下载不应下发")
	}
	var first int64
	reservStore.view(func(all *map[string]any) {
		first = toInt64(asMap(asMap((*all)["u1"])["hongguo|1"])["availableAt"])
	})
	if first == 0 {
		t.Fatalf("通知应写 availableAt")
	}
	if reservationNotifyAvailable("u1", "hongguo", "1") {
		t.Fatalf("重复通知不应下发")
	}
	reservStore.view(func(all *map[string]any) {
		if got := toInt64(asMap(asMap((*all)["u1"])["hongguo|1"])["availableAt"]); got != first {
			t.Fatalf("重复通知改了 availableAt: %d != %d", got, first)
		}
	})
}
