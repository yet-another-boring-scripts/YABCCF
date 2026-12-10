package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

// One loopback port serves two things for the claude we start:
//   - /p/<process>/...  the model API. The request goes to the server, which forwards it; the answer streams back.
//   - CONNECT           HTTPS_PROXY for everything else claude or its tools do. Anthropic's own hosts (and the
//     telemetry services claude knows) are relayed through the server instead of dialled from here.
var blockedSuffixes = []string{"anthropic.com", "claude.ai", "claude.com", "statsig.com", "statsigapi.net", "sentry.io", "datadoghq.com"}

var blockedCount atomic.Int64

func blocked(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(host, "."))
	for _, s := range blockedSuffixes {
		if h == s || strings.HasSuffix(h, "."+s) {
			return true
		}
	}
	return false
}

func (r *Runner) listen() error {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	r.tunnelPort = l.Addr().(*net.TCPAddr).Port
	up := firstEnv("HTTPS_PROXY", "https_proxy") // the proxy this computer itself needs for the internet, if any
	go func() {
		_ = http.Serve(l, http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) { r.handle(w, q, up) }))
	}()
	return nil
}

func firstEnv(keys ...string) string {
	for _, k := range keys {
		if v := os.Getenv(k); v != "" {
			return v
		}
	}
	return ""
}

func (r *Runner) handle(w http.ResponseWriter, q *http.Request, upstreamProxy string) {
	switch {
	case q.Method == http.MethodConnect:
		r.connect(w, q, upstreamProxy)
	case strings.HasPrefix(q.URL.Path, "/p/") && q.URL.Host == "":
		r.api(w, q)
	default:
		http.Error(w, "yabccf-runner: only the model tunnel and CONNECT are served here", http.StatusNotImplemented)
	}
}

func newID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// api tunnels one model call.
func (r *Runner) api(w http.ResponseWriter, q *http.Request) {
	rest := strings.TrimPrefix(q.URL.Path, "/p/")
	proc, path, _ := strings.Cut(rest, "/")
	path = "/" + path
	if q.URL.RawQuery != "" {
		path += "?" + q.URL.RawQuery
	}
	body, err := io.ReadAll(io.LimitReader(q.Body, 48<<20))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	hdr := map[string]string{}
	for k, v := range q.Header {
		hdr[strings.ToLower(k)] = strings.Join(v, ", ")
	}
	rid := newID()
	ch := make(chan Msg, 256)
	r.mu.Lock()
	r.reqs[rid] = ch
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.reqs, rid)
		r.mu.Unlock()
	}()
	r.send(map[string]any{"t": "req", "rid": rid, "proc": proc, "method": q.Method, "path": path, "headers": hdr, "body": base64.StdEncoding.EncodeToString(body)})
	fl, _ := w.(http.Flusher)
	started := false
	for {
		select {
		case <-q.Context().Done():
			r.send(map[string]any{"t": "abort", "rid": rid})
			return
		case <-time.After(15 * time.Minute):
			r.send(map[string]any{"t": "abort", "rid": rid})
			return
		case m := <-ch:
			switch m.T {
			case "res":
				for k, v := range m.Headers {
					switch k {
					case "transfer-encoding", "connection", "content-length", "keep-alive":
						continue
					}
					switch x := v.(type) {
					case string:
						w.Header().Set(k, x)
					case []any:
						for _, e := range x {
							w.Header().Add(k, fmt.Sprint(e))
						}
					}
				}
				w.WriteHeader(m.Status)
				started = true
			case "chunk":
				if b, err := base64.StdEncoding.DecodeString(m.D); err == nil && started {
					_, _ = w.Write(b)
					if fl != nil {
						fl.Flush()
					}
				}
			case "end":
				if !started {
					http.Error(w, "no answer from the server", http.StatusBadGateway)
				}
				return
			}
		}
	}
}

func (r *Runner) connect(w http.ResponseWriter, q *http.Request, upstreamProxy string) {
	host, _, err := net.SplitHostPort(q.Host)
	if err != nil {
		host = q.Host
	}
	if blocked(host) {
		r.relay(w, q)
		return
	}
	dst, err := dial(q.Host, upstreamProxy)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		dst.Close()
		http.Error(w, "cannot hijack", http.StatusInternalServerError)
		return
	}
	src, _, err := hj.Hijack()
	if err != nil {
		dst.Close()
		return
	}
	_, _ = src.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	go func() { _, _ = io.Copy(dst, src); dst.Close() }()
	_, _ = io.Copy(src, dst)
	src.Close()
}

// dial reaches host:port directly, or through the proxy this computer already uses.
func dial(addr, proxy string) (net.Conn, error) {
	if proxy == "" {
		return net.DialTimeout("tcp", addr, 15*time.Second)
	}
	pu, err := url.Parse(proxy)
	if err != nil || pu.Host == "" {
		return net.DialTimeout("tcp", addr, 15*time.Second)
	}
	c, err := net.DialTimeout("tcp", pu.Host, 15*time.Second)
	if err != nil {
		return nil, err
	}
	auth := ""
	if pu.User != nil {
		pw, _ := pu.User.Password()
		auth = "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(pu.User.Username()+":"+pw)) + "\r\n"
	}
	fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n%s\r\n", addr, addr, auth)
	resp, err := http.ReadResponse(bufio.NewReader(c), &http.Request{Method: http.MethodConnect})
	if err != nil || resp.StatusCode != 200 {
		c.Close()
		return nil, fmt.Errorf("the proxy refused %s", addr)
	}
	return c, nil
}

// relay carries a CONNECT to one of Anthropic's hosts through the server, which opens the socket there. Nothing from this
// computer ever leaves toward those hosts, not even through its own proxy.
func (r *Runner) relay(w http.ResponseWriter, q *http.Request) {
	rid := newID()
	ch := make(chan Msg, 256)
	r.mu.Lock()
	r.reqs[rid] = ch
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.reqs, rid)
		r.mu.Unlock()
	}()
	blockedCount.Add(1)
	r.send(map[string]any{"t": "cn", "rid": rid, "host": q.Host})
	select {
	case m := <-ch:
		if m.T != "res" || m.Status != 200 {
			log.Printf("the server would not relay %s", q.Host)
			http.Error(w, "relay refused", http.StatusBadGateway)
			return
		}
	case <-time.After(30 * time.Second):
		r.send(map[string]any{"t": "cx", "rid": rid})
		http.Error(w, "relay timeout", http.StatusGatewayTimeout)
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		r.send(map[string]any{"t": "cx", "rid": rid})
		http.Error(w, "cannot hijack", http.StatusInternalServerError)
		return
	}
	src, _, err := hj.Hijack()
	if err != nil {
		r.send(map[string]any{"t": "cx", "rid": rid})
		return
	}
	defer src.Close()
	_, _ = src.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := src.Read(buf)
			if n > 0 {
				r.send(map[string]any{"t": "cd", "rid": rid, "d": base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if err != nil {
				r.send(map[string]any{"t": "cx", "rid": rid})
				return
			}
		}
	}()
	for m := range ch {
		if m.T == "end" {
			return
		}
		if b, err := base64.StdEncoding.DecodeString(m.D); err == nil {
			_, _ = src.Write(b)
		}
	}
}
