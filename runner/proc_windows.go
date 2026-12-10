//go:build windows

package main

import (
	"os/exec"
	"strconv"
	"syscall"
)

func prepare(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
} // CREATE_NO_WINDOW

func (p *Proc) kill(sig string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd == nil {
		p.sig = sig
		return
	}
	if p.cmd.Process != nil { // there are no signals here: end the whole tree
		k := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(p.cmd.Process.Pid))
		prepare(k)
		_ = k.Run()
	}
}

func exitStatus(cmd *exec.Cmd) (int, string) { return cmd.ProcessState.ExitCode(), "" }
