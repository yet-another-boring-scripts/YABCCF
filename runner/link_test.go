package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// The server drops a runner whose pong is late: it must get through while a big message is still on its way.
func TestPingIsAnsweredDuringABigSend(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	inTime := make(chan bool, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		c, err := websocket.Accept(w, q, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer c.CloseNow()
		c.SetReadLimit(64 << 20)
		_, msg, err := c.Reader(ctx)
		if err != nil {
			t.Error(err)
			return
		}
		pong := make(chan error, 1)
		buf, total, asked := make([]byte, 64<<10), 0, false
		for {
			n, err := msg.Read(buf)
			total += n
			if !asked && total > 1<<20 {
				asked = true
				go func() { pong <- c.Ping(ctx) }()
			}
			if err != nil {
				break
			}
			time.Sleep(time.Millisecond) // a slow link
		}
		select {
		case err := <-pong:
			inTime <- err == nil
		default:
			inTime <- false
		}
	}))
	defer srv.Close()
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	go func() { _, _, _ = c.Read(ctx) }() // answers pings
	(&Runner{conn: c}).send(map[string]any{"t": "req", "body": strings.Repeat("a", 32<<20)})
	select {
	case ok := <-inTime:
		if !ok {
			t.Fatal("the pong came only after the whole message")
		}
	case <-ctx.Done():
		t.Fatal("the message did not arrive")
	}
}
