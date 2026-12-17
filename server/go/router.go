package main

import (
	"net/http"
	"strings"
)

type handler func(*Ctx)

type route struct {
	method  string
	parts   []string
	handler handler
}

type router struct {
	routes []route
}

func newRouter() *router { return &router{} }

func (r *router) add(method, pattern string, h handler) {
	method = strings.ToUpper(method)
	pattern = strings.TrimSpace(pattern)
	if pattern == "" || pattern[0] != '/' {
		pattern = "/" + pattern
	}
	r.routes = append(r.routes, route{method: method, parts: strings.Split(pattern, "/"), handler: h})
}

func (r *router) GET(p string, h handler)    { r.add(http.MethodGet, p, h) }
func (r *router) POST(p string, h handler)   { r.add(http.MethodPost, p, h) }
func (r *router) PUT(p string, h handler)    { r.add(http.MethodPut, p, h) }
func (r *router) DELETE(p string, h handler) { r.add(http.MethodDelete, p, h) }

// match 找第一个匹配的路由，返回路径参数。静态段优先于参数段（先注册静态的即可，这里做精确优先两轮）。
func (r *router) match(method, path string) (handler, map[string]string) {
	segs := strings.Split(path, "/")
	// 第一轮：只匹配全静态段路由
	for pass := 0; pass < 2; pass++ {
		for _, rt := range r.routes {
			if rt.method != method || len(rt.parts) != len(segs) {
				continue
			}
			params := map[string]string{}
			ok := true
			for i, p := range rt.parts {
				if p == "" {
					if segs[i] == "" {
						continue
					}
					ok = false
					break
				}
				if strings.HasPrefix(p, ":") {
					if pass == 0 { // 第一轮跳过带参数的路由
						ok = false
						break
					}
					params[p[1:]] = segs[i]
					continue
				}
				if idx := strings.Index(p, ":"); idx > 0 {
					// 段内参数，如 login-poster-:n.jpg
					if pass == 0 {
						ok = false
						break
					}
					rest := p[idx+1:]
					name, suffix := rest, ""
					if j := strings.Index(rest, "."); j >= 0 {
						name, suffix = rest[:j], rest[j:]
					}
					seg := segs[i]
					if !strings.HasPrefix(seg, p[:idx]) || !strings.HasSuffix(seg, suffix) || len(seg) <= idx+len(suffix) {
						ok = false
						break
					}
					params[name] = seg[idx : len(seg)-len(suffix)]
					continue
				}
				if p != segs[i] {
					ok = false
					break
				}
			}
			if ok {
				return rt.handler, params
			}
		}
	}
	return nil, nil
}

// allowedMethods 路径能匹配上的全部方法（405 的 Allow 头用）。
func (r *router) allowedMethods(path string) []string {
	seen := map[string]bool{}
	var out []string
	for _, rt := range r.routes {
		if seen[rt.method] {
			continue
		}
		if h, _ := r.match(rt.method, path); h != nil {
			seen[rt.method] = true
			out = append(out, rt.method)
		}
	}
	if seen[http.MethodGet] && !seen[http.MethodHead] {
		out = append(out, http.MethodHead)
	}
	return out
}

func (r *router) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	h, params := r.match(req.Method, req.URL.Path)
	if h == nil && req.Method == http.MethodHead {
		// HEAD 与 GET 同路由（原版 express 的 app.get 自动应答 HEAD）：
		// 静态文件 handler 自己抑制 body，其余 handler 的 body 由 net/http 在 HEAD 时丢弃。
		h, params = r.match(http.MethodGet, req.URL.Path)
	}
	c := &Ctx{W: w, R: req, Params: params}
	if h == nil {
		if allowed := r.allowedMethods(req.URL.Path); len(allowed) > 0 {
			w.Header().Set("Allow", strings.Join(allowed, ", "))
			jsonErr(c, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		jsonErr(c, http.StatusNotFound, "not found")
		return
	}
	defer func() {
		if rec := recover(); rec != nil {
			jsonErr(c, http.StatusInternalServerError, "internal error")
		}
	}()
	h(c)
}
