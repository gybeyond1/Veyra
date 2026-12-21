package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 标签缓存：同一源文件只留当前一份，旧 hash 副本删掉，别的文件不动。
func TestPruneAppleCacheVariants(t *testing.T) {
	dir := t.TempDir()
	names := []string{
		"剧.apple-aaaa1111.mp4", // 旧 hash，应删
		"剧.apple-bbbb2222.mp4", // 当前份，保留
		"别的剧.apple-cccc3333.mp4",
		"剧.mp4", // 原文件不动
	}
	for _, n := range names {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	pruneAppleCacheVariants(dir, "剧", "剧.apple-bbbb2222.mp4")
	if _, err := os.Stat(filepath.Join(dir, "剧.apple-aaaa1111.mp4")); !os.IsNotExist(err) {
		t.Fatal("旧 hash 缓存没删")
	}
	for _, n := range names[1:] {
		if _, err := os.Stat(filepath.Join(dir, n)); err != nil {
			t.Fatalf("%s 不该被删: %v", n, err)
		}
	}
}

// 转封装缓存：超 TTL 删、总量超上限按最旧删、最近用的保留。
func TestSweepStreamCache(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("TMPDIR", tmp)
	// 上限压到约 1KB，方便测容量清理（GB 小数）
	t.Setenv("VEYRA_STREAM_CACHE_MAX_GB", "0.000001")
	dir := streamCacheDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	mk := func(name string, size int, age time.Duration) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, make([]byte, size), 0o644); err != nil {
			t.Fatal(err)
		}
		mt := time.Now().Add(-age)
		if err := os.Chtimes(p, mt, mt); err != nil {
			t.Fatal(err)
		}
		return p
	}
	old := mk("old.mp4", 100, 8*24*time.Hour)    // 超 7 天 TTL
	older := mk("older.mp4", 1500, 2*time.Hour)  // 容量超限时最旧先删
	newer := mk("newer.mp4", 400, time.Hour)     // 保留
	recent := mk("recent.mp4", 400, time.Minute) // 5 分钟内不动
	sweepStreamCache()
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("超 TTL 缓存没删")
	}
	if _, err := os.Stat(older); !os.IsNotExist(err) {
		t.Fatal("超上限时最旧缓存没删")
	}
	if _, err := os.Stat(newer); err != nil {
		t.Fatalf("较新缓存不该删: %v", err)
	}
	if _, err := os.Stat(recent); err != nil {
		t.Fatalf("刚用的缓存不该删: %v", err)
	}
}
