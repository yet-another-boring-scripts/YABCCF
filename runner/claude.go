package main

import (
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
)

func platform() string {
	arch := runtime.GOARCH
	if arch == "amd64" {
		arch = "x64"
	}
	return runtime.GOOS + "-" + arch
}

// ensureClaude returns the claude to run and its version: the one named in the settings, or the server's own
// version, downloaded from the server (so this computer never needs Anthropic's download hosts).
func ensureClaude(ctx context.Context, cfg Config) (string, string, error) {
	if cfg.Claude != "" {
		v := ""
		if out, err := exec.CommandContext(ctx, cfg.Claude, "--version").Output(); err == nil {
			v = regexp.MustCompile(`\d+\.\d+\.\d+`).FindString(string(out))
		}
		return cfg.Claude, v, nil
	}
	url := cfg.Server + "/runner/claude/" + platform()
	get := func(method string) (*http.Response, error) {
		req, _ := http.NewRequestWithContext(ctx, method, url, nil)
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
		return (&http.Client{Timeout: 0}).Do(req)
	}
	head, err := get(http.MethodHead)
	if err != nil {
		return "", "", err
	}
	head.Body.Close()
	ver := head.Header.Get("X-Claude-Version")
	if head.StatusCode != 200 || ver == "" {
		return "", "", fmt.Errorf("the server cannot provide claude for %s (HTTP %d)", platform(), head.StatusCode)
	}
	if !regexp.MustCompile(`^\d+\.\d+\.\d+$`).MatchString(ver) {
		return "", "", fmt.Errorf("odd claude version %q from the server", ver)
	}
	name := "claude"
	if runtime.GOOS == "windows" {
		name = "claude.exe"
	}
	dest := filepath.Join(configDir(), "claude", ver, name)
	if _, err := os.Stat(dest); err == nil {
		return dest, ver, nil
	}
	log.Printf("downloading claude %s from the server (%d MB packed), once", ver, head.ContentLength>>20)
	resp, err := get(http.MethodGet)
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	zr, err := gzip.NewReader(resp.Body)
	if err != nil {
		return "", "", err
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return "", "", err
	}
	tmp := dest + ".part"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return "", "", err
	}
	if _, err := io.Copy(f, zr); err != nil {
		f.Close()
		os.Remove(tmp)
		return "", "", err
	}
	f.Close()
	if err := os.Rename(tmp, dest); err != nil {
		return "", "", err
	}
	// Older versions are not needed again.
	if ents, err := os.ReadDir(filepath.Dir(filepath.Dir(dest))); err == nil {
		for _, e := range ents {
			if e.IsDir() && e.Name() != ver {
				_ = os.RemoveAll(filepath.Join(filepath.Dir(filepath.Dir(dest)), e.Name()))
			}
		}
	}
	return dest, ver, nil
}
