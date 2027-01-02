//go:build windows

package main

import (
	"errors"
	"fmt"
	"image"
	"runtime"
	"sync"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	gdi32    = syscall.NewLazyDLL("gdi32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	setDPIAware      = user32.NewProc("SetProcessDpiAwarenessContext")
	getDpiForSystem  = user32.NewProc("GetDpiForSystem")
	getSystemMetrics = user32.NewProc("GetSystemMetrics")
	getDC            = user32.NewProc("GetDC")
	releaseDC        = user32.NewProc("ReleaseDC")
	sendInput        = user32.NewProc("SendInput")
	registerClass    = user32.NewProc("RegisterClassExW")
	createWindow     = user32.NewProc("CreateWindowExW")
	defWindowProc    = user32.NewProc("DefWindowProcW")
	showWindow       = user32.NewProc("ShowWindow")
	setWindowPos     = user32.NewProc("SetWindowPos")
	setLayered       = user32.NewProc("SetLayeredWindowAttributes")
	setAffinity      = user32.NewProc("SetWindowDisplayAffinity")
	setWindowRgn     = user32.NewProc("SetWindowRgn")
	beginPaint       = user32.NewProc("BeginPaint")
	endPaint         = user32.NewProc("EndPaint")
	getClientRect    = user32.NewProc("GetClientRect")
	fillRect         = user32.NewProc("FillRect")
	drawText         = user32.NewProc("DrawTextW")
	getMessage       = user32.NewProc("GetMessageW")
	peekMessage      = user32.NewProc("PeekMessageW")
	dispatchMessage  = user32.NewProc("DispatchMessageW")
	postThread       = user32.NewProc("PostThreadMessageW")
	setHook          = user32.NewProc("SetWindowsHookExW")
	unhook           = user32.NewProc("UnhookWindowsHookEx")
	nextHook         = user32.NewProc("CallNextHookEx")

	createDC      = gdi32.NewProc("CreateCompatibleDC")
	createDIB     = gdi32.NewProc("CreateDIBSection")
	selectObject  = gdi32.NewProc("SelectObject")
	bitBlt        = gdi32.NewProc("BitBlt")
	gdiFlush      = gdi32.NewProc("GdiFlush")
	deleteObject  = gdi32.NewProc("DeleteObject")
	deleteDC      = gdi32.NewProc("DeleteDC")
	solidBrush    = gdi32.NewProc("CreateSolidBrush")
	createFont    = gdi32.NewProc("CreateFontW")
	setTextColor  = gdi32.NewProc("SetTextColor")
	setBkMode     = gdi32.NewProc("SetBkMode")
	roundRectRgn  = gdi32.NewProc("CreateRoundRectRgn")
	currentThread = kernel32.NewProc("GetCurrentThreadId")
	moduleHandle  = kernel32.NewProc("GetModuleHandleW")
)

const banner = "YABCCF is using computer. ESC to cancel."

const (
	wmPaint      = 0x000F
	wmKeydown    = 0x0100
	wmSyskeydown = 0x0104
	wmShow       = 0x8001
	wmHide       = 0x8002
)

// Tests switch these; nothing else does.
var (
	bannerHiddenFromShots = true
	escAcceptsInjected    = false
)

type winDesktop struct {
	once   sync.Once
	thread uintptr
	ready  chan error
	result chan error
	shows  sync.Mutex

	mu     sync.Mutex
	cancel func()

	// Owned by the UI thread.
	window, hook, font, brush, hookProc uintptr
}

func newDesktop() desktop {
	// Physical pixels everywhere: screenshots, cursor and the banner agree on a scaled display.
	if setDPIAware.Find() == nil {
		setDPIAware.Call(^uintptr(3)) // PER_MONITOR_AWARE_V2
	}
	return &winDesktop{ready: make(chan error, 1), result: make(chan error, 1)}
}

func screenSize() (int, int) {
	w, _, _ := getSystemMetrics.Call(0)
	h, _, _ := getSystemMetrics.Call(1)
	return int(int32(w)), int(int32(h))
}

type bitmapInfo struct {
	size                   uint32
	width, height          int32
	planes, bits           uint16
	compression, imageSize uint32
	xppm, yppm             int32
	used, important        uint32
	colors                 [1]uint32
}

func (d *winDesktop) Capture() (*image.RGBA, error) {
	w, h := screenSize()
	if w <= 0 || h <= 0 {
		return nil, errors.New("this session has no screen")
	}
	screen, _, _ := getDC.Call(0)
	if screen == 0 {
		return nil, errors.New("cannot reach the screen")
	}
	defer releaseDC.Call(0, screen)
	mem, _, _ := createDC.Call(screen)
	defer deleteDC.Call(mem)
	info := bitmapInfo{size: 40, width: int32(w), height: int32(-h), planes: 1, bits: 32} // negative height: top row first
	var bits *byte                                                                        // Windows' own memory, BitBlt writes straight into it
	bmp, _, err := createDIB.Call(screen, uintptr(unsafe.Pointer(&info)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if bmp == 0 || bits == nil {
		return nil, fmt.Errorf("cannot create a bitmap of the screen: %w", err)
	}
	defer deleteObject.Call(bmp)
	old, _, _ := selectObject.Call(mem, bmp)
	defer selectObject.Call(mem, old)                                                                 // runs before the deletes above
	ok, _, err := bitBlt.Call(mem, 0, 0, uintptr(w), uintptr(h), screen, 0, 0, 0x00CC0020|0x40000000) // SRCCOPY|CAPTUREBLT
	if uint32(ok) == 0 {                                                                              // Windows sets only the low half of a 32-bit result
		return nil, fmt.Errorf("cannot capture the screen (locked, or a permission prompt is open): %w", err)
	}
	gdiFlush.Call()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	copy(img.Pix, unsafe.Slice(bits, len(img.Pix)))
	for i := 0; i < len(img.Pix); i += 4 { // BGRA to RGBA
		img.Pix[i], img.Pix[i+2], img.Pix[i+3] = img.Pix[i+2], img.Pix[i], 255
	}
	return img, nil
}

// Both are INPUT structures of 40 bytes (64-bit).
type mouseInput struct {
	kind, _           uint32
	dx, dy            int32
	data, flags, time uint32
	_                 uint32
	extra             uintptr
}

type keyInput struct {
	kind, _     uint32
	vk, scan    uint16
	flags, time uint32
	_           uint32
	extra       uintptr
	_           [8]byte
}

func send(p unsafe.Pointer) error {
	if n, _, err := sendInput.Call(1, uintptr(p), 40); uint32(n) != 1 {
		return fmt.Errorf("Windows refused the input (a window running as administrator is in front?): %w", err)
	}
	return nil
}

func mouse(dx, dy int32, data, flags uint32) error {
	in := mouseInput{kind: 0, dx: dx, dy: dy, data: data, flags: flags}
	return send(unsafe.Pointer(&in))
}

func (d *winDesktop) Move(x, y int) error {
	w, h := screenSize()
	return mouse(int32((x*65535+w/2)/max(w-1, 1)), int32((y*65535+h/2)/max(h-1, 1)), 0, 0x0001|0x8000) // MOVE|ABSOLUTE
}

func (d *winDesktop) Button(button int, down bool) error {
	flags := [3][2]uint32{{0x0002, 0x0004}, {0x0008, 0x0010}, {0x0020, 0x0040}}
	i := 1
	if down {
		i = 0
	}
	return mouse(0, 0, 0, flags[button][i])
}

func (d *winDesktop) Wheel(dx, dy int) error {
	if dy != 0 {
		return mouse(0, 0, uint32(int32(dy*120)), 0x0800)
	}
	return mouse(0, 0, uint32(int32(dx*120)), 0x1000)
}

func key(vk, scan uint16, flags uint32) error {
	in := keyInput{kind: 1, vk: vk, scan: scan, flags: flags}
	return send(unsafe.Pointer(&in))
}

func (d *winDesktop) Key(vk uint16, down bool) error {
	var flags uint32
	if vk >= 0x21 && vk <= 0x2E || vk == 0x5B || vk == 0x5D { // arrows, paging, insert, delete, win, menu
		flags |= 0x0001 // EXTENDEDKEY
	}
	if !down {
		flags |= 0x0002
	}
	return key(vk, 0, flags)
}

func (d *winDesktop) Rune(r rune) error {
	for _, u := range utf16.Encode([]rune{r}) {
		if err := errors.Join(key(0, u, 0x0004), key(0, u, 0x0004|0x0002)); err != nil {
			return err
		}
	}
	return nil
}

type rect struct{ left, top, right, bottom int32 }

type paintStruct struct {
	hdc        uintptr
	erase      int32
	rc         rect
	restore    int32
	incUpdate  int32
	rgbReserve [32]byte
}

type winClass struct {
	size, style                        uint32
	proc                               uintptr
	clsExtra, wndExtra                 int32
	instance, icon, cursor, background uintptr
	menuName, className                *uint16
	iconSm                             uintptr
}

type msg struct {
	hwnd           uintptr
	message        uint32
	wparam, lparam uintptr
	time           uint32
	x, y           int32
	private        uint32
}

type kbdHook struct {
	vk, scan, flags, time uint32
	extra                 uintptr
}

func utf(s string) *uint16 { p, _ := syscall.UTF16PtrFromString(s); return p }

func (d *winDesktop) paint(hwnd uintptr) {
	var ps paintStruct
	hdc, _, _ := beginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	var rc rect
	getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&rc)))
	fillRect.Call(hdc, uintptr(unsafe.Pointer(&rc)), d.brush)
	setBkMode.Call(hdc, 1) // transparent
	setTextColor.Call(hdc, 0x00FFFFFF)
	selectObject.Call(hdc, d.font)
	drawText.Call(hdc, uintptr(unsafe.Pointer(utf(banner))), ^uintptr(0), uintptr(unsafe.Pointer(&rc)), 0x25) // centred, one line
	endPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
}

// ui owns the banner window and the keyboard hook: both need one thread that reads messages.
func (d *winDesktop) ui() {
	runtime.LockOSThread()
	d.thread, _, _ = currentThread.Call()
	var m msg
	peekMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0, 0) // creates the thread's message queue
	instance, _, _ := moduleHandle.Call(0)
	dpi := uintptr(96)
	if getDpiForSystem.Find() == nil {
		dpi, _, _ = getDpiForSystem.Call()
	}
	px := func(n int) int { return n * int(dpi) / 96 }
	proc := syscall.NewCallback(func(hwnd, message, wparam, lparam uintptr) uintptr {
		if uint32(message) == wmPaint {
			d.paint(hwnd)
			return 0
		}
		r, _, _ := defWindowProc.Call(hwnd, message, wparam, lparam)
		return r
	})
	name := utf("yabccf-control")
	class := winClass{proc: proc, instance: instance, className: name}
	class.size = uint32(unsafe.Sizeof(class))
	registerClass.Call(uintptr(unsafe.Pointer(&class)))
	w, h := px(380), px(34)
	sw, _ := screenSize()
	// topmost, no taskbar entry, never focused, layered and transparent to the mouse
	d.window, _, _ = createWindow.Call(0x00000008|0x00000080|0x08000000|0x00080000|0x00000020,
		uintptr(unsafe.Pointer(name)), uintptr(unsafe.Pointer(utf(banner))), 0x80000000, // WS_POPUP
		uintptr((sw-w)/2), uintptr(px(8)), uintptr(w), uintptr(h), 0, 0, instance, 0)
	if d.window == 0 {
		d.ready <- errors.New("cannot create the banner window")
		return
	}
	setLayered.Call(d.window, 0, 235, 2) // LWA_ALPHA
	rgn, _, _ := roundRectRgn.Call(0, 0, uintptr(w+1), uintptr(h+1), uintptr(px(18)), uintptr(px(18)))
	setWindowRgn.Call(d.window, rgn, 1)
	if bannerHiddenFromShots {
		setAffinity.Call(d.window, 0x11) // excluded from capture (Windows 10 2004+)
	}
	d.brush, _, _ = solidBrush.Call(0x00302420)
	d.font, _, _ = createFont.Call(uintptr(-px(15)), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(utf("Segoe UI"))))
	d.hookProc = syscall.NewCallback(func(code, wparam uintptr, k *kbdHook) uintptr {
		down := wparam == wmKeydown || wparam == wmSyskeydown
		if int32(code) == 0 && escCancels(down, k.vk, k.flags&0x10 != 0 && !escAcceptsInjected) {
			d.mu.Lock()
			cancel := d.cancel
			d.mu.Unlock()
			if cancel != nil {
				cancel()
			}
			return 1 // the application does not get this ESC
		}
		r, _, _ := nextHook.Call(0, code, wparam, uintptr(unsafe.Pointer(k)))
		return r
	})
	d.ready <- nil
	for {
		if r, _, _ := getMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0); int32(r) <= 0 {
			return
		}
		switch {
		case m.hwnd == 0 && m.message == wmShow:
			var err error
			if d.hook == 0 {
				var callErr error
				d.hook, _, callErr = setHook.Call(13, d.hookProc, instance, 0) // WH_KEYBOARD_LL
				if d.hook == 0 {
					err = fmt.Errorf("cannot watch for ESC: %w", callErr)
				}
			}
			if err == nil {
				showWindow.Call(d.window, 4)                               // shown without focus
				setWindowPos.Call(d.window, ^uintptr(0), 0, 0, 0, 0, 0x13) // back on top; no move, size or focus
			}
			d.result <- err
		case m.hwnd == 0 && m.message == wmHide:
			if d.hook != 0 {
				unhook.Call(d.hook)
				d.hook = 0
			}
			showWindow.Call(d.window, 0)
		default:
			dispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
		}
	}
}

func (d *winDesktop) start() error {
	var err error
	d.once.Do(func() {
		go d.ui()
		err = <-d.ready
	})
	if err == nil && d.window == 0 {
		err = errors.New("there is no banner window")
	}
	return err
}

func (d *winDesktop) Show(cancel func()) error {
	d.shows.Lock()
	defer d.shows.Unlock()
	if err := d.start(); err != nil {
		return err
	}
	d.mu.Lock()
	d.cancel = cancel
	d.mu.Unlock()
	if r, _, err := postThread.Call(d.thread, wmShow, 0, 0); uint32(r) == 0 {
		return err
	}
	return <-d.result
}

func (d *winDesktop) Hide() {
	d.shows.Lock()
	defer d.shows.Unlock()
	if d.thread != 0 {
		postThread.Call(d.thread, wmHide, 0, 0)
	}
}
