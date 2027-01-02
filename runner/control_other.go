//go:build !windows

package main

// shortcut: remote control is Windows only; add a desktop for macOS or Linux (X11) when such a computer needs it.
func newDesktop() desktop { return nil }
