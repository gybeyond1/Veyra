package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type Ctx struct {
	W      http.ResponseWriter
	R      *http.Request
	Params map[string]string
	User   *userRecord // auth 中间件填充
	Actor  *actorInfo  // downloadAuth 填充
	Token  string
}

func (c *Ctx) param(name string) string {
	if c.Params == nil {
		return ""
	}
	return c.Params[name]
}

func (c *Ctx) query(name string) string { return c.R.URL.Query().Get(name) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if v != nil {
		_ = json.NewEncoder(w).Encode(v)
	}
}

func jsonOK(c *Ctx, v any) { writeJSON(c.W, http.StatusOK, v) }

func jsonErr(c *Ctx, status int, msg string) {
	writeJSON(c.W, status, map[string]any{"error": msg})
}

func (c *Ctx) bodyJSON(v any) error {
	dec := json.NewDecoder(io.LimitReader(c.R.Body, 4<<20))
	dec.UseNumber()
	return dec.Decode(v)
}

// bodyString 读原始请求体（评论接口需要字符串体参与签名）。
func (c *Ctx) bodyString() string {
	b, _ := io.ReadAll(io.LimitReader(c.R.Body, 4<<20))
	return string(b)
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func nowMs() int64  { return time.Now().UnixMilli() }
func nowSec() int64 { return time.Now().Unix() }

var bearerRE = regexp.MustCompile(`(?i)^Bearer\s+([a-f0-9]{64})$`)

func extractBearer(r *http.Request) string {
	m := bearerRE.FindStringSubmatch(r.Header.Get("Authorization"))
	if m == nil {
		return ""
	}
	return m[1]
}

func clampInt(s string, def, lo, hi int) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		return def
	}
	if n < lo {
		return lo
	}
	if n > hi {
		return hi
	}
	return n
}

func toInt(v any) int {
	switch x := v.(type) {
	case float64:
		return int(x)
	case json.Number:
		n, _ := strconv.Atoi(string(x))
		return n
	case int:
		return x
	case int64:
		return int(x)
	case string:
		n, _ := strconv.Atoi(x)
		return n
	}
	return 0
}

func toInt64(v any) int64 {
	switch x := v.(type) {
	case float64:
		return int64(x)
	case json.Number:
		n, _ := strconv.ParseInt(string(x), 10, 64)
		return n
	case int64:
		return x
	case int:
		return int64(x)
	case string:
		n, _ := strconv.ParseInt(x, 10, 64)
		return n
	}
	return 0
}

func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if v == nil {
		return ""
	}
	return strings.TrimSpace(toString(v))
}

func toString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case json.Number:
		return string(x)
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	default:
		b, _ := json.Marshal(v)
		return string(b)
	}
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func asSlice(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	// 内部构造的 typed slice（如 []map[string]any）也要认：
	// cgHome 把 cgCategory 的 items 再过 cgCardSlice 时曾被这里吞成空，
	// 首页 recommend/newest 有数据但 items/homepageRecommend 全空。
	if v == nil {
		return nil
	}
	rv := reflect.ValueOf(v)
	if rv.Kind() == reflect.Slice || rv.Kind() == reflect.Array {
		out := make([]any, rv.Len())
		for i := 0; i < rv.Len(); i++ {
			out[i] = rv.Index(i).Interface()
		}
		return out
	}
	return nil
}
