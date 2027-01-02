// Remote control: an agent on the server sees this computer's screen and drives its mouse and keyboard. While it
// does, a banner sits at the top of the screen and a physical press of ESC takes the control away.
package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"math"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// desktop is the screen and input of this computer.
type desktop interface {
	Capture() (*image.RGBA, error) // the primary screen, in its physical pixels
	Move(x, y int) error
	Button(button int, down bool) error // 0 left, 1 right, 2 middle
	Wheel(dx, dy int) error             // notches; up and right are positive
	Key(vk uint16, down bool) error
	Rune(r rune) error
	Show(cancel func()) error // the banner; ESC pressed by a person calls cancel
	Hide()
}

const (
	shotEdge   = 1280             // the model reads a screenshot no wider or taller than this without resizing it
	shotPixels = 1_100_000        // and no bigger than this
	idleHide   = 90 * time.Second // the banner goes away when nothing has happened for this long
	escGrace   = 3 * time.Second  // actions already on their way when ESC was pressed are dropped too
	settle     = 400 * time.Millisecond
)

var (
	errEscaped  = errors.New("cancelled: the user pressed ESC")
	errReleased = errors.New("cancelled: control was released")
)

// Action is one step, named like the model's own computer tool.
type Action struct {
	Action   string  `json:"action"`
	At       []int   `json:"coordinate"`
	From     []int   `json:"start_coordinate"`
	Text     string  `json:"text"`
	Dir      string  `json:"scroll_direction"`
	Amount   int     `json:"scroll_amount"`
	Duration float64 `json:"duration"`
}

type control struct {
	d     desktop
	onEsc func()

	run sync.Mutex // one action at a time

	mu       sync.Mutex
	escaped  time.Time
	released time.Time
	idle     *time.Timer
	shot     image.Point // size of the screenshot the model last saw: its coordinates are in it
	screen   image.Point
}

func (c *control) cancel() {
	c.mu.Lock()
	c.escaped = time.Now()
	c.mu.Unlock()
	go func() {
		c.d.Hide()
		if c.onEsc != nil {
			c.onEsc()
		}
	}()
}

// stopped says why an action that arrived at this time must not go on: ESC, or the control was released since.
func (c *control) stopped(arrived time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.escaped.IsZero() && !arrived.After(c.escaped.Add(escGrace)) {
		return errEscaped
	}
	if arrived.Before(c.released) {
		return errReleased
	}
	return nil
}

func (c *control) release() {
	c.mu.Lock()
	c.released = time.Now()
	if c.idle != nil {
		c.idle.Stop()
	}
	c.mu.Unlock()
	c.d.Hide()
}

// do runs one action and answers with what the screen looks like after it.
func (c *control) do(a Action, arrived time.Time) (map[string]any, error) {
	if a.Action == "release" {
		c.release()
		return map[string]any{}, nil
	}
	c.run.Lock()
	defer c.run.Unlock()
	if err := c.stopped(arrived); err != nil {
		return nil, err
	}
	// No banner and no ESC means no control at all.
	if err := c.d.Show(c.cancel); err != nil {
		return nil, fmt.Errorf("cannot show the banner: %w", err)
	}
	c.mu.Lock()
	if c.idle != nil {
		c.idle.Stop()
	}
	c.idle = time.AfterFunc(idleHide, c.d.Hide)
	c.mu.Unlock()
	if a.Action != "screenshot" {
		if err := c.input(a, arrived); err != nil {
			return nil, err
		}
		time.Sleep(settle)
	}
	if err := c.stopped(arrived); err != nil {
		return nil, err
	}
	return c.look()
}

func (c *control) look() (map[string]any, error) {
	img, err := c.d.Capture()
	if err != nil {
		return nil, err
	}
	screen := img.Bounds().Size()
	w, h := shotSize(screen.X, screen.Y)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, shrink(img, w, h), &jpeg.Options{Quality: 80}); err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.shot, c.screen = image.Pt(w, h), screen
	c.mu.Unlock()
	return map[string]any{"image": base64.StdEncoding.EncodeToString(buf.Bytes()), "width": w, "height": h}, nil
}

// point turns a coordinate of the last screenshot into a pixel of the screen.
func (c *control) point(p []int) (int, int, error) {
	c.mu.Lock()
	shot, screen := c.shot, c.screen
	c.mu.Unlock()
	if shot.X == 0 {
		return 0, 0, errors.New("take a screenshot first: coordinates are pixels of the screenshot")
	}
	if len(p) != 2 || p[0] < 0 || p[1] < 0 || p[0] >= shot.X || p[1] >= shot.Y {
		return 0, 0, fmt.Errorf("coordinate must be [x, y] inside the %dx%d screenshot", shot.X, shot.Y)
	}
	return (2*p[0] + 1) * screen.X / (2 * shot.X), (2*p[1] + 1) * screen.Y / (2 * shot.Y), nil
}

var buttons = map[string]struct{ button, clicks int }{
	"left_click": {0, 1}, "right_click": {1, 1}, "middle_click": {2, 1}, "double_click": {0, 2}, "triple_click": {0, 3},
}

func (c *control) input(a Action, arrived time.Time) error {
	move := func(p []int) error {
		x, y, err := c.point(p)
		if err != nil {
			return err
		}
		return c.d.Move(x, y)
	}
	click := func(button int) error {
		if err := c.d.Button(button, true); err != nil {
			return err
		}
		return c.d.Button(button, false)
	}
	if b, ok := buttons[a.Action]; ok {
		if a.At != nil {
			if err := move(a.At); err != nil {
				return err
			}
		}
		// Modifiers held during the click: text "ctrl" or "shift".
		var held []uint16
		if a.Text != "" {
			var err error
			if held, err = parseKeys(a.Text); err != nil {
				return err
			}
		}
		return c.holding(held, func() error {
			for range b.clicks {
				if err := click(b.button); err != nil {
					return err
				}
			}
			return nil
		})
	}
	switch a.Action {
	case "mouse_move":
		return move(a.At)
	case "left_click_drag":
		if err := move(a.From); err != nil {
			return err
		}
		if err := c.d.Button(0, true); err != nil {
			return err
		}
		time.Sleep(50 * time.Millisecond)
		err := move(a.At)
		time.Sleep(50 * time.Millisecond)
		return errors.Join(err, c.d.Button(0, false)) // the button never stays down
	case "scroll":
		if a.At != nil {
			if err := move(a.At); err != nil {
				return err
			}
		}
		n := a.Amount
		if n <= 0 {
			n = 3
		}
		n = min(n, 50)
		switch a.Dir {
		case "up":
			return c.d.Wheel(0, n)
		case "down", "":
			return c.d.Wheel(0, -n)
		case "left":
			return c.d.Wheel(-n, 0)
		case "right":
			return c.d.Wheel(n, 0)
		}
		return fmt.Errorf("unknown scroll_direction %q", a.Dir)
	case "type":
		if !utf8.ValidString(a.Text) {
			return errors.New("text is not valid UTF-8")
		}
		for _, r := range strings.ReplaceAll(a.Text, "\r\n", "\n") {
			if err := c.stopped(arrived); err != nil {
				return err
			}
			var err error
			switch r {
			case '\n':
				err = c.tap([]uint16{keyNames["return"]})
			case '\t':
				err = c.tap([]uint16{keyNames["tab"]})
			default:
				err = c.d.Rune(r)
			}
			if err != nil {
				return err
			}
			time.Sleep(4 * time.Millisecond)
		}
		return nil
	case "key":
		keys, err := parseKeys(a.Text)
		if err != nil {
			return err
		}
		return c.tap(keys)
	case "wait":
		for end := time.Now().Add(time.Duration(min(max(a.Duration, 0), 10) * float64(time.Second))); time.Now().Before(end); {
			if err := c.stopped(arrived); err != nil {
				return err
			}
			time.Sleep(50 * time.Millisecond)
		}
		return nil
	}
	return fmt.Errorf("unknown action %q", a.Action)
}

// holding presses the keys, runs f and releases them in reverse order, also when something failed.
func (c *control) holding(keys []uint16, f func() error) error {
	var err error
	down := 0
	for _, k := range keys {
		if err = c.d.Key(k, true); err != nil {
			break
		}
		down++
	}
	if err == nil {
		err = f()
	}
	for i := down - 1; i >= 0; i-- {
		err = errors.Join(err, c.d.Key(keys[i], false))
	}
	return err
}

func (c *control) tap(keys []uint16) error { return c.holding(keys, func() error { return nil }) }

// Windows virtual-key codes under the names the model uses (xdotool's).
var keyNames = map[string]uint16{
	"return": 0x0D, "enter": 0x0D, "tab": 0x09, "escape": 0x1B, "esc": 0x1B, "space": 0x20, "backspace": 0x08,
	"delete": 0x2E, "insert": 0x2D, "home": 0x24, "end": 0x23, "page_up": 0x21, "pageup": 0x21, "prior": 0x21,
	"page_down": 0x22, "pagedown": 0x22, "next": 0x22, "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
	"ctrl": 0x11, "control": 0x11, "shift": 0x10, "alt": 0x12, "super": 0x5B, "win": 0x5B, "cmd": 0x5B, "meta": 0x5B,
	"print": 0x2C, "menu": 0x5D, "caps_lock": 0x14, "capslock": 0x14,
	";": 0xBA, "=": 0xBB, "plus": 0xBB, "equal": 0xBB, ",": 0xBC, "comma": 0xBC, "-": 0xBD, "minus": 0xBD,
	".": 0xBE, "period": 0xBE, "/": 0xBF, "slash": 0xBF, "`": 0xC0, "[": 0xDB, "\\": 0xDC, "]": 0xDD, "'": 0xDE,
}

// parseKeys reads a chord like "ctrl+shift+t".
func parseKeys(text string) ([]uint16, error) {
	var out []uint16
	for _, name := range strings.Split(strings.ToLower(strings.TrimSpace(text)), "+") {
		if vk, ok := keyNames[name]; ok {
			out = append(out, vk)
		} else if len(name) == 1 && (name[0] >= 'a' && name[0] <= 'z' || name[0] >= '0' && name[0] <= '9') {
			out = append(out, uint16(strings.ToUpper(name)[0]))
		} else if n, err := strconv.Atoi(strings.TrimPrefix(name, "f")); err == nil && strings.HasPrefix(name, "f") && n >= 1 && n <= 24 {
			out = append(out, uint16(0x70+n-1))
		} else {
			return nil, fmt.Errorf("unknown key %q in %q", name, text)
		}
	}
	return out, nil
}

// escCancels: only a key pressed by a person takes control away; the agent's own ESC reaches the application.
func escCancels(down bool, vk uint32, injected bool) bool { return down && vk == 0x1B && !injected }

func shotSize(w, h int) (int, int) {
	s := min(1, float64(shotEdge)/float64(max(w, h)), math.Sqrt(shotPixels/float64(w*h)))
	return max(1, int(float64(w)*s)), max(1, int(float64(h)*s))
}

// shrink averages the source pixels under each target pixel, which keeps text readable.
func shrink(src *image.RGBA, w, h int) *image.RGBA {
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	if w == sw && h == sh {
		return src
	}
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		y0, y1 := y*sh/h, max((y+1)*sh/h, y*sh/h+1)
		for x := range w {
			x0, x1 := x*sw/w, max((x+1)*sw/w, x*sw/w+1)
			var r, g, b int
			for sy := y0; sy < y1; sy++ {
				row := src.Pix[sy*src.Stride+x0*4 : sy*src.Stride+x1*4]
				for i := 0; i < len(row); i += 4 {
					r, g, b = r+int(row[i]), g+int(row[i+1]), b+int(row[i+2])
				}
			}
			n := (y1 - y0) * (x1 - x0)
			o := y*dst.Stride + x*4
			dst.Pix[o], dst.Pix[o+1], dst.Pix[o+2], dst.Pix[o+3] = uint8(r/n), uint8(g/n), uint8(b/n), 255
		}
	}
	return dst
}
