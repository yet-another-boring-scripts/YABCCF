package main

import (
	"context"
	"encoding/base64"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Transcripts mirrors claude's session files (.jsonl) for the projects it is working in to the server, which keeps the
// web chat history from them. Append-only: the server tells us how many bytes of a file it already holds.
type Transcripts struct {
	r     *Runner
	mu    sync.Mutex
	files map[string]*fstate
}

type fstate struct {
	sent    int64
	known   bool // the server has told us where it is
	probing bool
	reset   bool
}

func newTranscripts(r *Runner) *Transcripts { return &Transcripts{r: r, files: map[string]*fstate{}} }

func claudeHome() string {
	if v := os.Getenv("CLAUDE_CONFIG_DIR"); v != "" {
		return v
	}
	h, _ := os.UserHomeDir()
	return filepath.Join(h, ".claude")
}

var nonAlnum = regexp.MustCompile(`[^a-zA-Z0-9]`)

func (t *Transcripts) loop(ctx context.Context) {
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		t.r.mu.Lock()
		var ps []*Proc
		for _, p := range t.r.procs {
			if st, _ := p.times(); !st.IsZero() {
				ps = append(ps, p)
			}
		}
		keep := t.r.old[:0]
		for _, p := range t.r.old {
			if _, en := p.times(); time.Since(en) < 5*time.Second {
				keep = append(keep, p)
				ps = append(ps, p)
			}
		}
		t.r.old = keep
		connected := t.r.conn != nil
		t.r.mu.Unlock()
		if !connected {
			t.mu.Lock()
			t.files = map[string]*fstate{} // after a reconnect the server may hold something else: ask again
			t.mu.Unlock()
			continue
		}
		for _, p := range ps {
			t.scan(p)
		}
	}
}

func (t *Transcripts) scan(p *Proc) {
	root := filepath.Join(claudeHome(), "projects")
	dir := filepath.Join(root, nonAlnum.ReplaceAllString(p.cwd, "-"))
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".jsonl") {
			return nil
		}
		rel, e := filepath.Rel(root, path)
		if e != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		info, e := d.Info()
		if e != nil {
			return nil
		}
		t.mu.Lock()
		st := t.files[rel]
		if st == nil {
			if start, _ := p.times(); info.ModTime().Before(start.Add(-2 * time.Second)) {
				t.mu.Unlock()
				return nil // not touched by this run
			}
			st = &fstate{}
			t.files[rel] = st
		}
		if !st.known {
			probe := !st.probing
			st.probing = true
			t.mu.Unlock()
			if probe {
				t.r.send(map[string]any{"t": "tr", "rel": rel, "off": info.Size(), "d": ""})
			}
			return nil
		}
		sent, reset := st.sent, st.reset
		t.mu.Unlock()
		if info.Size() < sent {
			sent, reset = 0, true
		}
		t.push(rel, path, sent, info.Size(), reset)
		return nil
	})
}

func (t *Transcripts) push(rel, path string, from, size int64, reset bool) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	sent, want := from, int64(512<<10)
	for sent < size {
		buf := make([]byte, min(size-sent, want))
		got, _ := f.ReadAt(buf, sent)
		buf = buf[:got]
		i := lastNewline(buf)
		if i < 0 {
			if sent+int64(got) >= size {
				return // an unfinished last line: wait for the rest
			}
			want *= 2 // one line longer than the chunk
			continue
		}
		buf = buf[:i+1] // whole lines only
		t.r.send(map[string]any{"t": "tr", "rel": rel, "off": sent, "reset": reset, "d": base64.StdEncoding.EncodeToString(buf)})
		sent += int64(len(buf))
		reset, want = false, 512<<10
		t.mu.Lock()
		if st := t.files[rel]; st != nil {
			st.sent, st.reset = sent, false
		}
		t.mu.Unlock()
	}
}

func lastNewline(b []byte) int {
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == '\n' {
			return i
		}
	}
	return -1
}

// at is the server saying how much of a file it holds.
func (t *Transcripts) at(m Msg) {
	t.mu.Lock()
	defer t.mu.Unlock()
	st := t.files[m.Rel]
	if st == nil {
		st = &fstate{}
		t.files[m.Rel] = st
	}
	st.known, st.probing = true, false
	local := int64(-1)
	if fi, err := os.Stat(filepath.Join(claudeHome(), "projects", filepath.FromSlash(m.Rel))); err == nil {
		local = fi.Size()
	}
	if m.Size <= local {
		st.sent, st.reset = m.Size, false
	} else { // the server holds more than this computer has: start over
		st.sent, st.reset = 0, true
	}
}
