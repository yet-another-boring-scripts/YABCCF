package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

// install makes the runner start when the user signs in. It needs no administrator rights.
func install(on bool) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	switch runtime.GOOS {
	case "windows":
		dir := filepath.Join(os.Getenv("APPDATA"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
		f := filepath.Join(dir, "yabccf-runner.vbs")
		if !on {
			return remove(f)
		}
		// A .vbs launcher keeps the console window hidden.
		body := fmt.Sprintf("CreateObject(\"WScript.Shell\").Run Chr(34) & \"%s\" & Chr(34) & \" run\", 0, False\r\n", exe)
		if err := os.WriteFile(f, []byte(body), 0o644); err != nil {
			return err
		}
		fmt.Println("Installed:", f)
	case "linux":
		dir, _ := os.UserConfigDir()
		f := filepath.Join(dir, "systemd", "user", "yabccf-runner.service")
		if !on {
			return remove(f)
		}
		if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
			return err
		}
		unit := fmt.Sprintf("[Unit]\nDescription=YABCCF runner\nAfter=network-online.target\n\n[Service]\nExecStart=%s run\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n", exe)
		if err := os.WriteFile(f, []byte(unit), 0o644); err != nil {
			return err
		}
		fmt.Println("Installed:", f, "\nNow run: systemctl --user daemon-reload && systemctl --user enable --now yabccf-runner")
	case "darwin":
		home, _ := os.UserHomeDir()
		f := filepath.Join(home, "Library", "LaunchAgents", "ai.yabccf.runner.plist")
		if !on {
			return remove(f)
		}
		plist := fmt.Sprintf("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<plist version=\"1.0\"><dict><key>Label</key><string>ai.yabccf.runner</string><key>ProgramArguments</key><array><string>%s</string><string>run</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>\n", exe)
		if err := os.WriteFile(f, []byte(plist), 0o644); err != nil {
			return err
		}
		fmt.Println("Installed:", f, "\nNow run: launchctl load", f)
	default:
		return fmt.Errorf("autostart is not supported on %s", runtime.GOOS)
	}
	return nil
}

func remove(f string) error {
	if err := os.Remove(f); err != nil && !os.IsNotExist(err) {
		return err
	}
	fmt.Println("Removed:", f)
	return nil
}
