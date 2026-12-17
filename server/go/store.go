package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"time"
)

// store[T] 管理一个 JSON 文件：启动时载入内存，更新在锁内改-写，.tmp + rename 原子替换。
// 载入时先以默认值打底再覆盖存量字段（settings 缺字段不丢默认）；
// 文件损坏时把原文件改名留档，绝不静默当空数据再覆盖回去。
//
// 两种落盘节奏（对齐原版 index.js 的 flush / flushSync 分工）：
//   - update：改完立刻同步落盘，关键写（注册/登录/删用户等）用，响应发出前已落盘；
//   - mutate：只改内存 + 1 秒防抖合并落盘，热路径（会话活跃时间、下载进度）用，
//     避免每几秒把整个 JSON 文件重写一遍。正常退出 flushAll 会把待写刷完。
type store[T any] struct {
	mu    sync.RWMutex
	path  string
	data  T
	dirty bool
	timer *time.Timer
}

func newStore[T any](name string, def T) *store[T] {
	s := &store[T]{path: filepath.Join(cfg.DataDir, name), data: def}
	b, err := os.ReadFile(s.path)
	if err != nil {
		return s
	}
	v := def
	if err := json.Unmarshal(b, &v); err != nil {
		backup := fmt.Sprintf("%s.corrupt-%d", s.path, time.Now().Unix())
		if rerr := os.Rename(s.path, backup); rerr == nil {
			log.Printf("[store] %s 损坏(%v)，原文件留档 %s，使用默认值启动", name, err, backup)
		} else {
			log.Printf("[store] %s 损坏(%v)且留档失败(%v)，使用默认值启动", name, err, rerr)
		}
		return s
	}
	s.data = v
	s.ensureMap()
	return s
}

// ensureMap 顶层是 map 的 store（users/sessions/library/reservations）：
// 文件里写了 null 或 {} 时 unmarshal 会把默认 map 冲成 nil，后续赋值直接 panic。
func (s *store[T]) ensureMap() {
	rv := reflect.ValueOf(&s.data).Elem()
	if rv.Kind() == reflect.Map && rv.IsNil() {
		rv.Set(reflect.MakeMap(rv.Type()))
	}
}

// get 返回深拷贝（经 JSON 往返），调用方在锁外读写不会与并发更新竞态。
// 注意：改深拷贝不会回写 store——要改数据走 update/mutate，别拿 get 的结果改完再 flush。
func (s *store[T]) get() T {
	s.mu.RLock()
	defer s.mu.RUnlock()
	b, err := json.Marshal(s.data)
	if err != nil {
		return s.data
	}
	var v T
	if err := json.Unmarshal(b, &v); err != nil {
		return s.data
	}
	return v
}

func (s *store[T]) update(fn func(*T) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureMap()
	if fn != nil {
		if err := fn(&s.data); err != nil {
			return err
		}
	}
	return s.flushLocked()
}

// mutate 只改内存并防抖落盘（1 秒内多次变更合并成一次写，首个变更起计时不顺延）。
func (s *store[T]) mutate(fn func(*T)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureMap()
	if fn != nil {
		fn(&s.data)
	}
	s.dirty = true
	if s.timer != nil {
		return
	}
	s.timer = time.AfterFunc(time.Second, func() {
		s.mu.Lock()
		s.timer = nil
		dirty := s.dirty
		s.mu.Unlock()
		if dirty {
			if err := s.flush(); err != nil {
				log.Printf("[store] 防抖落盘 %s 失败: %v", filepath.Base(s.path), err)
			}
		}
	})
}

// view 在锁内只读访问数据（回调内不得再调本 store 的 update/get，防死锁）。
func (s *store[T]) view(fn func(*T)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	fn(&s.data)
}

// flush 带锁落盘（关机刷盘用，禁止绕锁直调 flushLocked）。
func (s *store[T]) flush() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.flushLocked()
}

func (s *store[T]) flushLocked() error {
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	if err := writeJSONAtomic(s.path, s.data); err != nil {
		s.dirty = true
		return err
	}
	s.dirty = false
	return nil
}

func writeJSONAtomic(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	// tmp 名带唯一后缀：同一文件被两个 goroutine 同时写时共用 .tmp 会互相截断，
	// rename 出去的可能是半截 JSON。唯一 tmp + rename 保证落盘的永远是完整一份。
	tmp := fmt.Sprintf("%s.tmp-%d-%d", path, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func readJSON(path string, v any) bool {
	b, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	return json.Unmarshal(b, v) == nil
}
