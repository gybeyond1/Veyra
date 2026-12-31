package main

import (
	"reflect"
	"testing"
)

// 标题键去重：可播替代 upcoming 并占原位置、字段补齐；
// 不同季不误并，无季号合集版与单季版不误并。
func TestCgDedupSearchItemsPlayableReplacesUpcoming(t *testing.T) {
	items := []map[string]any{
		{"id": "1", "title": "山海经第二季", "upcoming": true, "episodeCount": int64(0),
			"badge": "待上线", "cover": "cover-upcoming"},
		{"id": "2", "title": "山海经第2季", "upcoming": false, "episodeCount": int64(80),
			"badge": "全 80 集", "cover": ""},
		{"id": "3", "title": "山海经第三季", "upcoming": true, "episodeCount": int64(0),
			"badge": "待上线", "cover": ""},
		{"id": "4", "title": "山海经", "upcoming": false, "episodeCount": int64(200),
			"badge": "全 200 集", "cover": "cover-full"},
		{"id": "5", "title": "山海经第二季", "upcoming": true, "episodeCount": int64(0),
			"badge": "待上线", "cover": ""},
	}
	out := cgDedupSearchItems(items)
	if len(out) != 3 {
		t.Fatalf("去重后应剩 3 条（第二季可播/第三季/无季号合集），实际 %d: %v", len(out), out)
	}
	if asString(out[0]["id"]) != "2" {
		t.Fatalf("第二季应由可播 id=2 替代 upcoming 占位并占原位置，实际 %v", out[0])
	}
	if cgBool(out[0]["upcoming"]) || asString(out[0]["badge"]) != "全 80 集" {
		t.Fatalf("替代后 upcoming 应清、badge 应为可播 badge，实际 %v", out[0])
	}
	if asString(out[0]["cover"]) != "cover-upcoming" {
		t.Fatalf("可播项无封面应由被替代项补齐，实际 %v", out[0])
	}
	if asString(out[1]["id"]) != "3" || !cgBool(out[1]["upcoming"]) {
		t.Fatalf("第三季不同季不得误并，实际 %v", out[1])
	}
	if asString(out[2]["id"]) != "4" {
		t.Fatalf("无季号合集版不得与单季版误并，实际 %v", out[2])
	}
}

// 同 id 合并：任一可播清 upcoming、「待上线」badge 换可播 badge；
// 双待上线保持待上线，可播在前不被待上线压住。
func TestCgMergeSearchItemClearsUpcoming(t *testing.T) {
	dst := map[string]any{"id": "1", "title": "山海经第二季", "upcoming": true,
		"episodeCount": int64(0), "badge": "待上线", "cover": "c1"}
	src := map[string]any{"id": "1", "title": "山海经第二季", "upcoming": false,
		"episodeCount": int64(80), "badge": "全 80 集", "cover": "c2", "description": "简介"}
	cgMergeSearchItem(dst, src)
	if cgBool(dst["upcoming"]) {
		t.Fatalf("同 id 一路可播应清 upcoming，实际 %v", dst)
	}
	if asString(dst["badge"]) != "全 80 集" {
		t.Fatalf("「待上线」badge 应换成可播 badge，实际 %v", dst)
	}
	if asString(dst["cover"]) != "c1" || toInt64(dst["episodeCount"]) != 80 ||
		asString(dst["description"]) != "简介" {
		t.Fatalf("已有字段保留、空字段补齐，实际 %v", dst)
	}

	playable := map[string]any{"id": "1", "upcoming": false, "episodeCount": int64(80), "badge": "全 80 集"}
	upcoming := map[string]any{"id": "1", "upcoming": true, "episodeCount": int64(0), "badge": "待上线"}
	cgMergeSearchItem(playable, upcoming)
	if cgBool(playable["upcoming"]) || asString(playable["badge"]) != "全 80 集" {
		t.Fatalf("可播在前不得被待上线压住，实际 %v", playable)
	}

	bothUp := map[string]any{"id": "1", "upcoming": true, "episodeCount": int64(0), "badge": "待上线"}
	cgMergeSearchItem(bothUp, map[string]any{"id": "1", "upcoming": true,
		"episodeCount": int64(0), "badge": "待上线"})
	if !cgBool(bothUp["upcoming"]) || asString(bothUp["badge"]) != "待上线" {
		t.Fatalf("双待上线应保持待上线，实际 %v", bothUp)
	}
}

// 标题匹配判定：全名归一相等 / 季名基底+季号相等才算同剧同季。
func TestCgTitleMatch(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"山海经第二季", "山海经第2季", true},
		{"山海经 第二季", "山海经第二季", true},
		{"山海经：第二季", "山海经第二季", true},
		{"山海经", "山海经", true},
		{"山海经第二季", "山海经第三季", false},
		{"山海经", "山海经第一季", false},
		{"山海经第一季", "山海经", false},
		{"山海经全集", "山海经第一季", false},
		{"别的剧第二季", "山海经第二季", false},
		{"", "山海经", false},
		{"山海经", "", false},
	}
	for _, tc := range cases {
		if got := cgTitleMatch(tc.a, tc.b); got != tc.want {
			t.Errorf("cgTitleMatch(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
	}
	if cgTitleKey("山海经第二季") == cgTitleKey("山海经第三季") {
		t.Error("不同季标题键不得相同")
	}
	if cgTitleKey("山海经") == cgTitleKey("山海经第一季") {
		t.Error("无季号与第一季标题键不得相同")
	}
	if cgTitleKey("山海经第二季") != cgTitleKey("山海经第2季") {
		t.Error("同季不同写法标题键应相同")
	}
}

// Add 新字段：缺失保留旧值（旧客户端/旧数据），传了覆盖；
// availableAt 传 0 不抹掉已记录上线时间，notifiedAt 恒保留。
// 370 字段：schedulePublishTime/subscribeNum 正值更新、0 不抹旧值，
// subInfo 非空更新、空不抹旧值，scheduleCheckedAt 取较大不回退。
func TestReservationBuildItemCompat(t *testing.T) {
	prev := map[string]any{
		"id": "1", "source": "hongguo", "title": "山海经第二季", "cover": "c1",
		"seasonIndex": int64(2), "albumId": "a1", "episodeLabel": "全 80 集",
		"addedAt": int64(100), "availableAt": int64(111), "notifiedAt": int64(222),
		"schedulePublishTime": int64(1700000000), "subInfo": "预计1月5日上线",
		"subscribeNum": int64(1234), "scheduleCheckedAt": int64(555),
	}
	old := reservationBuildItem(prev, reservationAddInput{ID: "1", Source: "hongguo"})
	if toInt64(old["seasonIndex"]) != 2 || asString(old["albumId"]) != "a1" ||
		asString(old["episodeLabel"]) != "全 80 集" || toInt64(old["availableAt"]) != 111 ||
		toInt64(old["notifiedAt"]) != 222 || toInt64(old["addedAt"]) != 100 ||
		toInt64(old["schedulePublishTime"]) != 1700000000 ||
		asString(old["subInfo"]) != "预计1月5日上线" ||
		toInt64(old["subscribeNum"]) != 1234 || toInt64(old["scheduleCheckedAt"]) != 555 {
		t.Fatalf("旧客户端不传新字段应全保留旧值，实际 %v", old)
	}
	upd := reservationBuildItem(prev, reservationAddInput{
		ID: "1", Source: "hongguo", SeasonIndex: int64(3), AlbumID: "a2",
		EpisodeLabel: "更新至 10 集", AvailableAt: int64(0),
		SchedulePublishTime: int64(0), SubInfo: "", SubscribeNum: int64(0),
		ScheduleCheckedAt: int64(444), // 小于旧值，不得回退
	})
	if toInt64(upd["seasonIndex"]) != 3 || asString(upd["albumId"]) != "a2" ||
		asString(upd["episodeLabel"]) != "更新至 10 集" {
		t.Fatalf("传了新字段应覆盖，实际 %v", upd)
	}
	if toInt64(upd["availableAt"]) != 111 {
		t.Fatalf("availableAt 传 0 不得抹掉已记录上线时间，实际 %v", upd)
	}
	if toInt64(upd["schedulePublishTime"]) != 1700000000 ||
		asString(upd["subInfo"]) != "预计1月5日上线" ||
		toInt64(upd["subscribeNum"]) != 1234 || toInt64(upd["scheduleCheckedAt"]) != 555 {
		t.Fatalf("370 字段传 0/空/较小值不得抹旧值或回退，实际 %v", upd)
	}
	upd2 := reservationBuildItem(prev, reservationAddInput{
		ID: "1", Source: "hongguo",
		SchedulePublishTime: int64(1700100000), SubInfo: "预计1月6日上线",
		SubscribeNum: int64(2000), ScheduleCheckedAt: int64(666),
	})
	if toInt64(upd2["schedulePublishTime"]) != 1700100000 ||
		asString(upd2["subInfo"]) != "预计1月6日上线" ||
		toInt64(upd2["subscribeNum"]) != 2000 || toInt64(upd2["scheduleCheckedAt"]) != 666 {
		t.Fatalf("370 字段传正值/非空/较大值应更新，实际 %v", upd2)
	}
	fresh := reservationBuildItem(nil, reservationAddInput{ID: "9", Source: "hongguo", Title: "新剧"})
	if toInt64(fresh["seasonIndex"]) != 0 || asString(fresh["albumId"]) != "" ||
		toInt64(fresh["availableAt"]) != 0 || toInt64(fresh["addedAt"]) == 0 ||
		toInt64(fresh["schedulePublishTime"]) != 0 || asString(fresh["subInfo"]) != "" ||
		toInt64(fresh["subscribeNum"]) != 0 || toInt64(fresh["scheduleCheckedAt"]) != 0 {
		t.Fatalf("全新预约新字段应为零值、addedAt 应写入，实际 %v", fresh)
	}
}

// id 迁移：bucket key 同步换、cover 补齐、只写 availableAt 不碰 notifiedAt；
// 撞上已有同 id 预约合并成一条。
func TestReservationApplyHitMigration(t *testing.T) {
	bucket := map[string]any{
		"hongguo|1": map[string]any{"id": "1", "source": "hongguo", "title": "山海经第二季",
			"cover": "", "addedAt": int64(100), "availableAt": int64(0), "notifiedAt": int64(0)},
	}
	key := reservationApplyHit(bucket, "hongguo|1", &reservationHit{ID: "2", Cover: "c2"}, 999)
	if key != "hongguo|2" || bucket["hongguo|1"] != nil {
		t.Fatalf("迁移后 key 应同步换到新 id，实际 key=%s bucket=%v", key, bucket)
	}
	m := asMap(bucket["hongguo|2"])
	if asString(m["id"]) != "2" || asString(m["cover"]) != "c2" ||
		toInt64(m["availableAt"]) != 999 || toInt64(m["notifiedAt"]) != 0 {
		t.Fatalf("迁移应补 cover、写 availableAt、不碰 notifiedAt，实际 %v", m)
	}

	collide := map[string]any{
		"hongguo|1": map[string]any{"id": "1", "source": "hongguo", "title": "山海经第二季",
			"cover": "c1", "seasonIndex": int64(2), "addedAt": int64(100),
			"availableAt": int64(0), "notifiedAt": int64(0)},
		"hongguo|2": map[string]any{"id": "2", "source": "hongguo", "title": "山海经第二季",
			"cover": "", "addedAt": int64(200), "availableAt": int64(0), "notifiedAt": int64(0)},
	}
	key = reservationApplyHit(collide, "hongguo|1", &reservationHit{ID: "2"}, 999)
	if key != "hongguo|2" || len(collide) != 1 {
		t.Fatalf("迁移撞已有预约应合并成一条，实际 key=%s bucket=%v", key, collide)
	}
	m = asMap(collide["hongguo|2"])
	if asString(m["cover"]) != "c1" || toInt64(m["seasonIndex"]) != 2 ||
		toInt64(m["addedAt"]) != 100 || toInt64(m["availableAt"]) != 999 {
		t.Fatalf("合并应补齐字段、addedAt 取较早，实际 %v", m)
	}
}

// 确认制 + 370 存量口径：check 只回 availableAt>0 未确认的存量（重复回
// 直到 ack），未上线项不触发后端检测、不被写 availableAt；旧数据
// notifiedAt>0 不返回。返回项带 370 新字段。
func TestReservationCheckStoredOnlyAndAck(t *testing.T) {
	dir := t.TempDir()
	oldDir, oldStore := cfg.DataDir, reservStore
	cfg.DataDir = dir
	reservStore = newStore[map[string]any]("reservations.json", map[string]any{})
	t.Cleanup(func() { cfg.DataDir, reservStore = oldDir, oldStore })

	_ = reservStore.update(func(all *map[string]any) error {
		(*all)["u1"] = map[string]any{
			"hongguo|1": map[string]any{"id": "1", "source": "hongguo", "title": "已上线未确认",
				"addedAt": int64(100), "availableAt": int64(500), "notifiedAt": int64(0),
				"schedulePublishTime": int64(1700000000), "subInfo": "预计1月5日上线",
				"subscribeNum": int64(1234), "scheduleCheckedAt": int64(555)},
			"hongguo|2": map[string]any{"id": "2", "source": "hongguo", "title": "旧版已提醒",
				"addedAt": int64(100), "availableAt": int64(0), "notifiedAt": int64(600)},
			"hongguo|3": map[string]any{"id": "3", "source": "hongguo", "title": "未上线待客户端本地检测",
				"addedAt": int64(100), "availableAt": int64(0), "notifiedAt": int64(0)},
		}
		return nil
	})
	for i := 0; i < 2; i++ {
		available := reservationAvailableItems("u1")
		if len(available) != 1 || asString(asMap(available[0])["id"]) != "1" {
			t.Fatalf("第 %d 次 check 应只重复返回存量未确认项，实际 %v", i+1, available)
		}
		it := asMap(available[0])
		if toInt64(it["schedulePublishTime"]) != 1700000000 ||
			asString(it["subInfo"]) != "预计1月5日上线" ||
			toInt64(it["subscribeNum"]) != 1234 || toInt64(it["scheduleCheckedAt"]) != 555 {
			t.Fatalf("check 返回应带 370 新字段，实际 %v", it)
		}
	}
	// 未上线项不得被后端检测改写（370 后端不扫上游）。
	reservStore.view(func(all *map[string]any) {
		m := asMap(asMap((*all)["u1"])["hongguo|3"])
		if toInt64(m["availableAt"]) != 0 {
			t.Fatalf("check 不得给未上线项写 availableAt，实际 %v", m)
		}
	})
	if acked := reservationAck("u1", []struct{ ID, Source string }{{"1", "hongguo"}}); acked != 1 {
		t.Fatalf("ack 应新确认 1 条，实际 %d", acked)
	}
	if acked := reservationAck("u1", []struct{ ID, Source string }{{"1", "hongguo"}}); acked != 0 {
		t.Fatalf("重复 ack 不应再计，实际 %d", acked)
	}
	if available := reservationAvailableItems("u1"); len(available) != 0 {
		t.Fatalf("ack 后 check 不应再返回，实际 %v", available)
	}
}

// check/ack 路由注册生效（无同路径重复注册把 ack 盖掉）。
func TestReservationRoutesRegistered(t *testing.T) {
	r := newRouter()
	registerRoutes(r)
	check, _ := r.match("POST", "/api/reservations/check")
	ack, _ := r.match("POST", "/api/reservations/ack")
	if check == nil || ack == nil {
		t.Fatalf("check/ack 路由应都注册，check=%v ack=%v", check != nil, ack != nil)
	}
	if reflect.ValueOf(check).Pointer() != reflect.ValueOf(handleReservationsCheck).Pointer() {
		t.Fatal("check 应指向 handleReservationsCheck")
	}
	if reflect.ValueOf(ack).Pointer() != reflect.ValueOf(handleReservationsAck).Pointer() {
		t.Fatal("ack 应指向 handleReservationsAck")
	}
}
