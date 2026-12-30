// Loopback-only fixture for dsh-mobile's alma_connection_perf_test.dart.
// Run with the test certificate and key. No production profile is accessed.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"github.com/coder/websocket"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/relaye2e"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"
)

func obj(kv ...any) *jsonx.Object {
	o := jsonx.NewObject()
	for i := 0; i < len(kv); i += 2 {
		o.Set(kv[i].(string), kv[i+1])
	}
	return o
}
func listen() net.Listener {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	return l
}

// Keep the original per-read fixture by default for regression comparisons.
var rtt = 50 * time.Millisecond

func main() {
	if len(os.Args) != 3 {
		log.Fatal("expected test certificate and key")
	}
	key := make([]byte, 32)
	rand.Read(key)
	code := base64.RawURLEncoding.EncodeToString(key)
	control, tls, blocked := listen(), listen(), listen()
	// A non-responding LAN endpoint holds the first slot until the client cancels it.
	go func() {
		for {
			c, e := blocked.Accept()
			if e != nil {
				return
			}
			go func() {
				defer c.Close()
				c.SetDeadline(time.Now().Add(2 * time.Second))
				b := make([]byte, 2048)
				for {
					if _, e := c.Read(b); e != nil {
						return
					}
				}
			}()
		}
	}()
	mux := http.NewServeMux()
	metadata := http.NewServeMux()
	metadata.HandleFunc("/fixture", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(code)) })
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		c, e := websocket.Accept(w, r, nil)
		if e != nil {
			return
		}
		defer c.CloseNow()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		var s *relaye2e.Session
		s = relaye2e.NewSession(relaye2e.Options{Role: relaye2e.Responder, Code: code, StrictOrder: true, ResponseWindow: true, CompressFrames: true,
			Send: func(data []byte, text bool) {
				kind := websocket.MessageBinary
				if text {
					kind = websocket.MessageText
				}
				if err := c.Write(ctx, kind, data); err != nil {
					cancel()
				}
			},
			OnError: func(string) { cancel() }, OnFrame: func(frame *jsonx.Object) {
				id := frame.Val("id")
				switch frame.Val("t") {
				case "hreq":
					body := []byte("[]")
					if frame.Val("path") == "/api/health" {
						body = []byte(`{"status":"ok","deviceId":"fixture-host"}`)
					}
					s.SendFrame(obj("t", "hres", "id", id, "status", 200.0))
					s.SendFrame(obj("t", "hchunk", "id", id, "b", body))
					s.SendFrame(obj("t", "hend", "id", id))
				case "wopen":
					s.SendFrame(obj("t", "wopened", "id", id))
				}
			}})
		for {
			kind, msg, e := c.Read(ctx)
			if e != nil {
				return
			}
			s.OnMessage(msg, kind == websocket.MessageText)
		}
	})
	go func() { log.Fatal(http.Serve(control, metadata)) }()
	switch os.Getenv("ALMA_BENCH_PROFILE") {
	case "lan":
		direct := listen()
		go func() { log.Fatal(http.Serve(direct, mux)) }()
		fmt.Println(control.Addr(), tls.Addr(), direct.Addr())
		log.Fatal(http.ServeTLS(tls, mux, os.Args[1], os.Args[2]))
	case "paced":
		if raw := os.Getenv("ALMA_BENCH_RTT_MS"); raw != "" {
			value, err := strconv.Atoi(raw)
			if err != nil || value < 1 || value > 400 {
				log.Fatal("Invalid RTT")
			}
			rtt = time.Duration(value) * time.Millisecond
		}
		proxy := listen()
		go func() {
			for {
				peer, err := proxy.Accept()
				if err != nil {
					return
				}
				go forward(peer, tls.Addr().String())
			}
		}()
		fmt.Println(control.Addr(), proxy.Addr(), blocked.Addr())
		log.Fatal(http.ServeTLS(tls, mux, os.Args[1], os.Args[2]))
	}
	fmt.Println(control.Addr(), tls.Addr(), blocked.Addr())
	log.Fatal(http.ServeTLS(shaped{tls}, mux, os.Args[1], os.Args[2]))
}

// Shape both directions of a local TLS connection, including its certificate exchanges.
type shaped struct{ net.Listener }

func (l shaped) Accept() (net.Conn, error) {
	c, e := l.Listener.Accept()
	if e != nil {
		return nil, e
	}
	return line{c}, nil
}

type line struct{ net.Conn }

func (n line) Read(b []byte) (int, error) {
	m, e := n.Conn.Read(b)
	time.Sleep(time.Millisecond*25 + time.Duration(m)*time.Second/1250000)
	return m, e
}
func (n line) Write(b []byte) (int, error) {
	time.Sleep(time.Millisecond*25 + time.Duration(len(b))*time.Second/1250000)
	return n.Conn.Write(b)
}

// Include one RTT for establishment of a fresh TCP connection. Individual writes
// queue in order at wire rate; propagation of successive packets can overlap.
func forward(peer net.Conn, addr string) {
	defer peer.Close()
	time.Sleep(rtt)
	host, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		return
	}
	defer host.Close()
	done := make(chan struct{})
	defer close(done)
	go stream(peer, host, done)
	stream(host, peer, done)
}

type packet struct {
	data []byte
	due  time.Time
}

// stream models bandwidth independently per direction, retaining packet order.
func stream(src, dst net.Conn, done <-chan struct{}) {
	q := make(chan packet, 64)
	go func() {
		defer close(q)
		var last time.Time
		for {
			b := make([]byte, 16384)
			n, err := src.Read(b)
			if n > 0 {
				now := time.Now()
				if last.Before(now) {
					last = now
				}
				last = last.Add(time.Duration(n) * time.Second / 1250000)
				select {
				case q <- packet{b[:n], last.Add(rtt / 2)}:
				case <-done:
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	defer dst.Close()
	for p := range q {
		time.Sleep(time.Until(p.due))
		if _, err := dst.Write(p.data); err != nil {
			return
		}
	}
}
