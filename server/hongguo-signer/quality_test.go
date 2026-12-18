package main

import "testing"

func variant(def, codec string, w, h int64) videoVariant {
	var v videoVariant
	v.MainURL = "https://example.com/" + def + "-" + codec
	v.VideoMeta.Definition = def
	v.VideoMeta.CodecType = codec
	v.VideoMeta.VWidth = w
	v.VideoMeta.VHeight = h
	return v
}

func TestPickVariant(t *testing.T) {
	list := []videoVariant{
		variant("360p", "h264", 360, 640),
		variant("480p", "h264", 480, 854),
		variant("720p", "bytevc1", 720, 1280),
		variant("1080p", "bytevc1", 1080, 1920),
		variant("1080p", "bytevc2", 1080, 1920),
	}
	cases := map[string]string{
		"auto": "1080p", "1080": "1080p", "720": "720p",
		"480": "480p", "360": "360p",
	}
	for quality, want := range cases {
		got, ok := pickVariant(list, quality)
		if !ok || got.VideoMeta.Definition != want || got.VideoMeta.CodecType == "bytevc2" {
			t.Errorf("pickVariant(%q) = %q/%q ok=%v, want %q", quality, got.VideoMeta.Definition, got.VideoMeta.CodecType, ok, want)
		}
	}
	// 无所选档：不高于所选的最高档
	got, _ := pickVariant([]videoVariant{variant("360p", "h264", 360, 640), variant("1080p", "h264", 1080, 1920)}, "720")
	if got.VideoMeta.Definition != "360p" {
		t.Errorf("fallback down = %q, want 360p", got.VideoMeta.Definition)
	}
	// 全高于所选：最低档
	got, _ = pickVariant([]videoVariant{variant("720p", "h264", 720, 1280), variant("1080p", "h264", 1080, 1920)}, "360")
	if got.VideoMeta.Definition != "720p" {
		t.Errorf("fallback lowest = %q, want 720p", got.VideoMeta.Definition)
	}
	// definition 认不出时按短边（竖屏）
	got, _ = pickVariant([]videoVariant{variant("", "h264", 720, 1280), variant("", "h264", 1080, 1920)}, "720")
	if got.VideoMeta.VWidth != 720 {
		t.Errorf("short-side pick width = %d, want 720", got.VideoMeta.VWidth)
	}
	if _, ok := pickVariant([]videoVariant{variant("1080p", "bytevc2", 1080, 1920)}, "auto"); ok {
		t.Error("only bytevc2 should not be pickable")
	}
}
