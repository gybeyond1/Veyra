package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

// store[T] 管理一个 JSON 文件：启动时载入内存，更新在锁内改-写，.tmp + rename 原子替换。
// 与 Node 版一致：单进程假设，关键路径同步落盘。
type store[T any] struct {
	mu   sync.Mutex
	path string
	data T
}

func newStore[T any](name string, def T) *store[T] {
	s := &store[T]{path: filepath.Join(cfg.DataDir, name), data: def}
	if b, err := os.ReadFile(s.path); err == nil {
		var v T
		if json.Unmarshal(b, &v) == nil {
			s.data = v
		}
	}
	return s
}

// get 返回数据的浅拷贝视图引用，仅在锁内使用；外部只读遍历请配合 do。
func (s *store[T]) get() T { return s.data }

// update 在锁内对数据做修改并立即落盘。fn 返回 error 时不落盘。
func (s *store[T]) update(fn func(*T) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn != nil {
		if err := fn(&s.data); err != nil {
			return err
		}
	}
	return s.flushLocked()
}

// view 在锁内只读访问数据。
func (s *store[T]) view(fn func(*T)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(&s.data)
}

func (s *store[T]) flushLocked() error {
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// writeJSONAtomic 把任意值原子写到一个指定路径（非 store 管理的场景，如 otp/settings）。
func writeJSONAtomic(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func readJSON(path string, v any) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	return json.Unmarshal(b, v) == nil
}
