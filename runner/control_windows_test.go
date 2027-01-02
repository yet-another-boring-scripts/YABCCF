//go:build windows

package main

import (
	"image/png"
	"os"
	"testing"
	"time"
	"unsafe"
)

// Needs a real desktop, so it only runs when asked: YABCCF_DESKTOP_TEST=<folder for the screenshot>.
// It moves the mouse for a moment and sends one ESC that the banner's own hook swallows.
func TestWindowsDesktop(t *testing.T) {
	dir := os.Getenv("YABCCF_DESKTOP_TEST")
	if dir == "" {
		t.Skip("set YABCCF_DESKTOP_TEST")
	}
	bannerHiddenFromShots = os.Getenv("YABCCF_BANNER_IN_SHOTS") == ""
	d := newDesktop().(*winDesktop)
	cancelled := make(chan struct{}, 1)
	if err := d.Show(func() { cancelled <- struct{}{} }); err != nil {
		t.Fatal(err)
	}
	defer d.Hide()
	time.Sleep(700 * time.Millisecond)
	img, err := d.Capture()
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(dir + `\shot.png`)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
	f.Close()
	t.Log("screen", img.Bounds())

	pos := user32.NewProc("GetCursorPos")
	var before, after struct{ x, y int32 }
	pos.Call(uintptr(unsafe.Pointer(&before)))
	for _, p := range [][2]int{{200, 300}, {img.Bounds().Dx() - 1, img.Bounds().Dy() - 1}} {
		if err := d.Move(p[0], p[1]); err != nil {
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
		pos.Call(uintptr(unsafe.Pointer(&after)))
		if int(after.x) != p[0] || int(after.y) != p[1] {
			t.Errorf("mouse at %d,%d, asked for %v", after.x, after.y, p)
		}
	}
	d.Move(int(before.x), int(before.y))

	escAcceptsInjected = true
	defer func() { escAcceptsInjected = false }()
	if err := d.Key(0x1B, true); err != nil {
		t.Fatal(err)
	}
	d.Key(0x1B, false)
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("ESC did not reach the hook")
	}
}
