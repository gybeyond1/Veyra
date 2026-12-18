package main

import "testing"

func TestNormalizeQuality(t *testing.T) {
	cases := map[string]string{
		"": "auto", "auto": "auto", "AUTO": "auto", "bogus": "auto",
		"360": "360", "480": "480", "720": "720", "1080": "1080",
		"720p": "720", " 1080P ": "1080", "540": "auto", "2160": "auto",
	}
	for in, want := range cases {
		if got := normalizeQuality(in); got != want {
			t.Errorf("normalizeQuality(%q) = %q, want %q", in, got, want)
		}
	}
}
