package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

// Msg is every frame the server can send us (see docs/runner.md).
type Msg struct {
	T       string            `json:"t"`
	ID      string            `json:"id"`
	Rid     string            `json:"rid"`
	D       string            `json:"d"`
	Args    []string          `json:"args"`
	Cwd     string            `json:"cwd"`
	Env     map[string]string `json:"env"`
	Sig     string            `json:"sig"`
	Status  int               `json:"status"`
	Headers map[string]any    `json:"headers"`
	Err     string            `json:"err"`
	Rel     string            `json:"rel"`
	Size    int64             `json:"size"`
	Op      string            `json:"op"`
	Root    string            `json:"root"`
	Path    string            `json:"path"`
	Content string            `json:"content"`
	Act     Action            `json:"act"`
}

var errUnauthorized = errors.New("the server refused the token")

type Runner struct {
	cfg Config

	mu    sync.Mutex
	conn  *websocket.Conn
	procs map[string]*Proc
	reqs  map[string]chan Msg
	old   []*Proc // finished a moment ago; their transcripts are still being pushed

	claudePath string
	claudeVer  string
	claudeOK   chan struct{}

	tunnelPort int
	sync       *Transcripts
	ctl        *control // nil where remote control is not offered
}

func run(args []string) error {
	cfg, err := flags("run", args)
	if err != nil {
		return err
	}
	if cfg.Server == "" || cfg.Token == "" {
		if fi, e := os.Stdin.Stat(); e == nil && fi.Mode()&os.ModeCharDevice != 0 {
			if err := setup(nil); err != nil {
				return err
			}
			cfg = loadConfig()
		} else {
			return errors.New("no server or token: run `yabccf-runner setup`, or pass --server and --token")
		}
	}
	if cfg.Server, err = normalizeServer(cfg.Server); err != nil {
		return err
	}
	if cfg.Name == "" {
		cfg.Name, _ = os.Hostname()
	}
	r := &Runner{cfg: cfg, procs: map[string]*Proc{}, reqs: map[string]chan Msg{}}
	r.sync = newTranscripts(r)
	if d := newDesktop(); d != nil {
		r.ctl = &control{d: d, onEsc: func() { r.send(map[string]any{"t": "cu-esc"}) }}
	}
	if err := r.listen(); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if os.Getenv("YABCCF_PARENT_PIPE") != "" {
		// Started by the YABCCF app: when the app goes away (even by crashing) its pipe closes and the runner leaves too.
		go func() { _, _ = io.Copy(io.Discard, os.Stdin); stop() }()
	}
	// claude and the tools it starts inherit this environment: the token is not theirs.
	_ = os.Unsetenv("YABCCF_TOKEN")
	_ = os.Unsetenv("YABCCF_PARENT_PIPE")
	go r.sync.loop(ctx)
	log.Printf("yabccf-runner %s on %s/%s, server %s", version, runtime.GOOS, runtime.GOARCH, cfg.Server)
	backoff := time.Second
	for ctx.Err() == nil {
		t0 := time.Now()
		err := r.session(ctx)
		r.killAll()
		if ctx.Err() != nil {
			break
		}
		wait := backoff
		if errors.Is(err, errUnauthorized) {
			log.Printf("%v: create a new token in the web page (Computers) and run `yabccf-runner setup`", err)
			wait = 30 * time.Second
		} else {
			log.Printf("disconnected: %v; retrying in %s", err, backoff)
			if time.Since(t0) > 30*time.Second {
				backoff = time.Second
			} else if backoff < 30*time.Second {
				backoff *= 2
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
	return nil
}

func (r *Runner) send(m map[string]any) {
	r.mu.Lock()
	c := r.conn
	r.mu.Unlock()
	if c == nil {
		return
	}
	b, _ := json.Marshal(m)
	// Long enough for tens of megabytes on a slow uplink, also for whoever waits behind them.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if err := writeInPieces(ctx, c, b); err != nil {
		c.Close(websocket.StatusGoingAway, "write failed")
	}
}

// writeInPieces sends one message as many frames. A model request carries the whole conversation, screenshots
// included; as a single frame it held back the answer to the server's ping until the connection was dropped.
func writeInPieces(ctx context.Context, c *websocket.Conn, b []byte) error {
	w, err := c.Writer(ctx, websocket.MessageText)
	if err != nil {
		return err
	}
	for len(b) > 0 {
		n := min(len(b), 32<<10)
		if _, err := w.Write(b[:n]); err != nil {
			return err
		}
		b = b[n:]
	}
	return w.Close()
}

func (r *Runner) hello() {
	home, _ := os.UserHomeDir()
	r.mu.Lock()
	ver := r.claudeVer
	r.mu.Unlock()
	r.send(map[string]any{"t": "hello", "name": r.cfg.Name, "os": runtime.GOOS, "arch": runtime.GOARCH, "version": version, "claude": ver, "home": home, "sep": string(os.PathSeparator), "control": r.ctl != nil})
}

func (r *Runner) session(ctx context.Context) error {
	wsURL := strings.Replace(r.cfg.Server, "http", "ws", 1) + "/runner/ws"
	dctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	c, resp, err := websocket.Dial(dctx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + r.cfg.Token}}})
	cancel()
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return errUnauthorized
		}
		return err
	}
	c.SetReadLimit(64 << 20)
	r.mu.Lock()
	r.conn = c
	r.claudeOK = make(chan struct{})
	r.mu.Unlock()
	defer func() {
		if r.ctl != nil {
			r.ctl.release()
		}
		r.mu.Lock()
		r.conn = nil
		r.mu.Unlock()
		c.Close(websocket.StatusNormalClosure, "")
	}()
	log.Printf("connected")
	r.hello()
	go func() {
		p, v, err := ensureClaude(ctx, r.cfg)
		if err != nil {
			log.Printf("claude is not available: %v", err)
			return
		}
		r.mu.Lock()
		r.claudePath, r.claudeVer = p, v
		close(r.claudeOK)
		r.mu.Unlock()
		log.Printf("claude %s ready: %s", v, p)
		r.hello()
	}()
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			return err
		}
		var m Msg
		if json.Unmarshal(data, &m) != nil {
			continue
		}
		switch m.T {
		case "spawn":
			// Registered here, not in the goroutine: the server writes to the process the moment it has asked for it.
			p := &Proc{id: m.ID, cwd: m.Cwd, in: newInbox()}
			r.mu.Lock()
			r.procs[m.ID] = p
			r.mu.Unlock()
			go r.spawn(p, m)
		case "in":
			if p := r.proc(m.ID); p != nil {
				if b, err := base64.StdEncoding.DecodeString(m.D); err == nil {
					p.in.push(b)
				}
			}
		case "inend":
			if p := r.proc(m.ID); p != nil {
				p.in.close()
			}
		case "kill":
			if p := r.proc(m.ID); p != nil {
				p.kill(m.Sig)
			}
		case "res", "chunk", "end":
			r.mu.Lock()
			ch := r.reqs[m.Rid]
			r.mu.Unlock()
			if ch != nil {
				ch <- m
			}
		case "fs":
			r.fs(m)
		case "cu":
			go r.control(m, time.Now())
		case "tr-at":
			r.sync.at(m)
		}
	}
}

// control runs one remote-control step and answers like a file operation ("fsr").
func (r *Runner) control(m Msg, arrived time.Time) {
	reply := map[string]any{"t": "fsr", "rid": m.Rid}
	if r.ctl == nil {
		reply["error"] = "remote control is not available on this computer"
	} else if data, err := r.ctl.do(m.Act, arrived); err != nil {
		reply["error"] = err.Error()
	} else {
		reply["data"] = data
	}
	r.send(reply)
}

func (r *Runner) proc(id string) *Proc {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.procs[id]
}

func (r *Runner) killAll() {
	r.mu.Lock()
	ps := make([]*Proc, 0, len(r.procs))
	for _, p := range r.procs {
		ps = append(ps, p)
	}
	r.mu.Unlock()
	for _, p := range ps {
		p.kill("SIGKILL")
	}
}

type Proc struct {
	id    string
	cwd   string
	start time.Time
	ended time.Time
	in    *inbox

	mu   sync.Mutex
	cmd  *exec.Cmd
	sig  string // a kill that arrived before the process started
	done bool
}

func (p *Proc) times() (start, ended time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.start, p.ended
}

// inbox holds what the server wrote to the process's stdin, in order, until the process can take it.
type inbox struct {
	mu     sync.Mutex
	cond   *sync.Cond
	q      [][]byte
	closed bool
}

func newInbox() *inbox {
	b := &inbox{}
	b.cond = sync.NewCond(&b.mu)
	return b
}

func (b *inbox) push(d []byte) {
	b.mu.Lock()
	b.q = append(b.q, d)
	b.mu.Unlock()
	b.cond.Signal()
}

func (b *inbox) close() {
	b.mu.Lock()
	b.closed = true
	b.mu.Unlock()
	b.cond.Broadcast()
}

func (b *inbox) pop() ([]byte, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for len(b.q) == 0 && !b.closed {
		b.cond.Wait()
	}
	if len(b.q) == 0 {
		return nil, false
	}
	d := b.q[0]
	b.q = b.q[1:]
	return d, true
}

func (r *Runner) spawn(p *Proc, m Msg) {
	exit := func(code int, sig, msg string) {
		r.mu.Lock()
		delete(r.procs, m.ID)
		r.mu.Unlock()
		p.in.close()
		r.send(map[string]any{"t": "exit", "id": m.ID, "code": code, "sig": sig, "err": msg})
	}
	select {
	case <-r.claudeOK:
	case <-time.After(15 * time.Minute):
		exit(-1, "", "claude is not available on this computer yet (see the runner log)")
		return
	}
	cmd := exec.Command(r.claudePath, m.Args...)
	cmd.Dir = m.Cwd
	cmd.Env = r.childEnv(m.ID, m.Env)
	prepare(cmd)
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	p.mu.Lock()
	if p.sig != "" { // killed while it was starting
		p.mu.Unlock()
		exit(-1, "SIGTERM", "")
		return
	}
	if err := cmd.Start(); err != nil {
		p.mu.Unlock()
		exit(-1, "", fmt.Sprintf("cannot start claude in %q: %v", m.Cwd, err))
		return
	}
	p.cmd, p.start = cmd, time.Now()
	p.mu.Unlock()
	go func() {
		for {
			d, ok := p.in.pop()
			if !ok {
				stdin.Close()
				return
			}
			if _, err := stdin.Write(d); err != nil {
				return
			}
		}
	}()
	var wg sync.WaitGroup
	pump := func(src io.Reader, kind string) {
		defer wg.Done()
		buf := make([]byte, 32*1024)
		for {
			n, err := src.Read(buf)
			if n > 0 {
				r.send(map[string]any{"t": kind, "id": m.ID, "d": base64.StdEncoding.EncodeToString(buf[:n])})
			}
			if err != nil {
				return
			}
		}
	}
	wg.Add(2)
	go pump(stdout, "out")
	go pump(stderr, "err")
	wg.Wait()
	_ = cmd.Wait()
	code, sig := exitStatus(cmd)
	r.mu.Lock()
	p.mu.Lock()
	p.ended = time.Now()
	p.mu.Unlock()
	r.old = append(r.old, p)
	r.mu.Unlock()
	exit(code, sig, "")
}

// childEnv: this computer's own environment, minus anything that would make claude talk to Anthropic or to another
// provider directly, plus the loopback tunnel. The server's switches are taken only if they are claude settings.
func (r *Runner) childEnv(id string, fromServer map[string]string) []string {
	drop := map[string]bool{"ANTHROPIC_API_KEY": true, "ANTHROPIC_AUTH_TOKEN": true, "CLAUDE_CODE_OAUTH_TOKEN": true, "CLAUDE_CODE_USE_BEDROCK": true,
		"CLAUDE_CODE_USE_VERTEX": true, "CLAUDE_CODE_USE_FOUNDRY": true, "AWS_BEARER_TOKEN_BEDROCK": true, "ANTHROPIC_BEDROCK_BASE_URL": true,
		"ANTHROPIC_VERTEX_BASE_URL": true, "ANTHROPIC_FOUNDRY_BASE_URL": true}
	env := map[string]string{}
	var order []string
	set := func(k, v string) {
		if _, ok := env[envKey(k)]; !ok {
			order = append(order, k)
		}
		env[envKey(k)] = v
	}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" && !drop[strings.ToUpper(k)] {
			set(k, v)
		}
	}
	for k, v := range fromServer {
		if safeServerEnv(k) {
			set(k, v)
		}
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", r.tunnelPort)
	for k, v := range map[string]string{
		"ANTHROPIC_BASE_URL":                       base + "/p/" + id,
		"ANTHROPIC_AUTH_TOKEN":                     "yabccf-tunnel",
		"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
		"DISABLE_AUTOUPDATER":                      "1",
		"DISABLE_TELEMETRY":                        "1",
		"DISABLE_ERROR_REPORTING":                  "1",
		"DO_NOT_TRACK":                             "1",
		"HTTPS_PROXY":                              base,
		"HTTP_PROXY":                               base,
		"NO_PROXY":                                 "127.0.0.1,localhost,::1",
	} {
		set(k, v)
	}
	if runtime.GOOS != "windows" { // Windows environment names are case-insensitive; elsewhere tools read the lower-case ones too
		set("https_proxy", base)
		set("http_proxy", base)
		set("no_proxy", "127.0.0.1,localhost,::1")
	}
	out := make([]string, 0, len(order))
	for _, k := range order {
		out = append(out, k+"="+env[envKey(k)])
	}
	return out
}

func envKey(k string) string {
	if runtime.GOOS == "windows" {
		return strings.ToUpper(k)
	}
	return k
}

func safeServerEnv(k string) bool {
	for _, p := range []string{"CLAUDE_CODE_", "CLAUDE_AGENT_SDK_", "MCP_", "ENABLE_", "DISABLE_", "BASH_", "MAX_", "API_TIMEOUT_MS", "DO_NOT_TRACK", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_"} {
		if strings.HasPrefix(k, p) {
			return k != "CLAUDE_CODE_OAUTH_TOKEN"
		}
	}
	return false
}
