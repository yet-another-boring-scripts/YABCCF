package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"time"

	"github.com/coder/websocket"
)

// doctor checks, one line each, what a failing setup usually lacks.
func doctor(args []string) error {
	cfg, err := flags("doctor", args)
	if err != nil {
		return err
	}
	ok := func(good bool, what string) {
		mark := "ok  "
		if !good {
			mark = "FAIL"
		}
		fmt.Printf("[%s] %s\n", mark, what)
	}
	ok(cfg.Server != "" && cfg.Token != "", "settings found ("+configFile()+")")
	if cfg.Server == "" || cfg.Token == "" {
		return fmt.Errorf("run `yabccf-runner setup`")
	}
	if cfg.Server, err = normalizeServer(cfg.Server); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, cfg.Server+"/health", nil)
	resp, err := http.DefaultClient.Do(req)
	if err == nil {
		resp.Body.Close()
	}
	ok(err == nil, "server reachable: "+cfg.Server)
	wsURL := cfg.Server
	wsURL = "ws" + wsURL[len("http"):] + "/runner/ws"
	c, r2, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": {"Bearer " + cfg.Token}}})
	if err == nil {
		c.Close(websocket.StatusNormalClosure, "")
	}
	ok(err == nil, "token accepted")
	if err != nil && r2 != nil {
		fmt.Println("      server answered", r2.Status)
	}
	if cfg.Claude != "" {
		_, e := exec.LookPath(cfg.Claude)
		ok(e == nil, "claude: "+cfg.Claude)
	} else {
		ok(true, "claude comes from the server ("+platform()+")")
	}
	if runtime.GOOS == "windows" {
		_, e := exec.LookPath("git")
		_, e2 := os.Stat(os.Getenv("CLAUDE_CODE_GIT_BASH_PATH"))
		ok(e == nil || e2 == nil, "Git for Windows (claude needs its bash)")
	}
	return nil
}
