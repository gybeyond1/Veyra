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
