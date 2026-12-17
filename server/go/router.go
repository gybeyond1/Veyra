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

func (r *router) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	h, params := r.match(req.Method, req.URL.Path)
	c := &Ctx{W: w, R: req, Params: params}
	if h == nil {
		// 未命中：若路径存在但方法不对，回 405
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
