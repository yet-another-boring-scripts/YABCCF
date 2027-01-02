package main

import (
	"errors"
	"fmt"
	"image"
	"strings"
	"testing"
	"time"
)

type fakeDesktop struct {
	log    []string
	cancel func()
	onRune func(n int)
	failOn uint16
	runes  int
}

func (f *fakeDesktop) add(format string, a ...any) { f.log = append(f.log, fmt.Sprintf(format, a...)) }
func (f *fakeDesktop) Capture() (*image.RGBA, error) {
	return image.NewRGBA(image.Rect(0, 0, 1920, 1080)), nil
}
func (f *fakeDesktop) Move(x, y int) error           { f.add("move %d %d", x, y); return nil }
func (f *fakeDesktop) Button(b int, down bool) error { f.add("button %d %v", b, down); return nil }
func (f *fakeDesktop) Wheel(dx, dy int) error        { f.add("wheel %d %d", dx, dy); return nil }
func (f *fakeDesktop) Show(cancel func()) error      { f.cancel = cancel; return nil }
func (f *fakeDesktop) Hide()                         {}
func (f *fakeDesktop) Key(vk uint16, down bool) error {
	f.add("key %X %v", vk, down)
	if down && vk == f.failOn {
		return errors.New("refused")
	}
	return nil
}
func (f *fakeDesktop) Rune(r rune) error {
	f.runes++
	if f.onRune != nil {
		f.onRune(f.runes)
	}
	return nil
}

func TestCoordinatesAreOfTheScreenshot(t *testing.T) {
	f := &fakeDesktop{}
	c := &control{d: f}
	if _, err := c.do(Action{Action: "left_click", At: []int{1, 1}}, time.Now()); err == nil {
		t.Fatal("a click before any screenshot must be refused")
	}
	shot, err := c.do(Action{Action: "screenshot"}, time.Now())
	if err != nil || shot["width"] != 1280 || shot["height"] != 720 {
		t.Fatalf("screenshot %v %v", shot["width"], err)
	}
	f.log = nil
	if _, err := c.do(Action{Action: "left_click", At: []int{640, 360}}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(f.log, "; "); got != "move 960 540; button 0 true; button 0 false" {
		t.Fatal(got)
	}
	if _, err := c.do(Action{Action: "mouse_move", At: []int{1280, 0}}, time.Now()); err == nil {
		t.Fatal("outside the screenshot")
	}
}

func TestEscStopsTypingAndWhatWasOnItsWay(t *testing.T) {
	f := &fakeDesktop{}
	c := &control{d: f}
	f.onRune = func(n int) {
		if n == 3 {
			f.cancel()
		}
	}
	queued := time.Now()
	if _, err := c.do(Action{Action: "type", Text: "abcdefgh"}, queued); !errors.Is(err, errEscaped) || f.runes != 3 {
		t.Fatal(err, f.runes)
	}
	if _, err := c.do(Action{Action: "screenshot"}, time.Now()); !errors.Is(err, errEscaped) {
		t.Fatal("an action right after ESC was already on its way", err)
	}
	if _, err := c.do(Action{Action: "screenshot"}, time.Now().Add(escGrace+time.Second)); err != nil {
		t.Fatal("a later action is the server's to allow", err)
	}
}

func TestReleaseStopsTypingToo(t *testing.T) {
	f := &fakeDesktop{}
	c := &control{d: f}
	f.onRune = func(n int) {
		if n == 2 {
			c.release()
		}
	}
	if _, err := c.do(Action{Action: "type", Text: "abcdefgh"}, time.Now()); !errors.Is(err, errReleased) || f.runes != 2 {
		t.Fatal("input must not go on without the banner", err, f.runes)
	}
	if _, err := c.do(Action{Action: "screenshot"}, time.Now()); err != nil {
		t.Fatal("control can be taken again", err)
	}
}

func TestKeys(t *testing.T) {
	f := &fakeDesktop{}
	c := &control{d: f}
	if _, err := c.do(Action{Action: "key", Text: "ctrl+shift+F5"}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(f.log, "; "); got != "key 11 true; key 10 true; key 74 true; key 74 false; key 10 false; key 11 false" {
		t.Fatal(got)
	}
	f.log, f.failOn = nil, 'A'
	if _, err := c.do(Action{Action: "key", Text: "ctrl+a"}, time.Now()); err == nil || strings.Join(f.log, "; ") != "key 11 true; key 41 true; key 11 false" {
		t.Fatal("a held key must be released after a failure", f.log)
	}
	if _, err := parseKeys("ctrl+nope"); err == nil {
		t.Fatal("unknown key")
	}
}

func TestOnlyAPersonsEscCancels(t *testing.T) {
	if !escCancels(true, 0x1B, false) || escCancels(true, 0x1B, true) || escCancels(false, 0x1B, false) || escCancels(true, 'A', false) {
		t.Fatal("escCancels")
	}
}

func TestShotSize(t *testing.T) {
	for _, s := range [][2]int{{1920, 1080}, {2560, 1440}, {3440, 1440}, {1080, 1920}, {1920, 1200}, {800, 600}} {
		w, h := shotSize(s[0], s[1])
		if w > shotEdge || h > shotEdge || w*h > shotPixels || w > s[0] {
			t.Fatal(s, w, h)
		}
	}
}
