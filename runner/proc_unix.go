//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

func prepare(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

func (p *Proc) kill(sig string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd == nil {
		p.sig = sig
		return
	}
	s := syscall.SIGTERM
	switch sig {
	case "SIGKILL":
		s = syscall.SIGKILL
	case "SIGINT":
		s = syscall.SIGINT
	}
	if p.cmd.Process != nil {
		_ = syscall.Kill(-p.cmd.Process.Pid, s) // the whole group: claude's own children too
	}
}

func exitStatus(cmd *exec.Cmd) (int, string) {
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return -1, signalName(ws.Signal())
	}
	return cmd.ProcessState.ExitCode(), ""
}

// signalName is the name Node uses (SIGTERM), not Go's description ("terminated").
func signalName(s syscall.Signal) string {
	names := map[syscall.Signal]string{syscall.SIGHUP: "SIGHUP", syscall.SIGINT: "SIGINT", syscall.SIGQUIT: "SIGQUIT", syscall.SIGABRT: "SIGABRT",
		syscall.SIGKILL: "SIGKILL", syscall.SIGSEGV: "SIGSEGV", syscall.SIGPIPE: "SIGPIPE", syscall.SIGTERM: "SIGTERM"}
	if n, ok := names[s]; ok {
		return n
	}
	return "SIGTERM"
}
