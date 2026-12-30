package mobilerelay

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/yetone/alma/server-go/internal/jsonx"
)

// A sleeping thread bridge closes its local socket. The same authenticated
// phone can reopen that ID and revalidate its directory without another login.
func TestReopenThreadsAndRevalidateDirectory(t *testing.T) {
	t.Setenv("ALMA_NO_RELAY_ETAG", "")
	handler := http.NewServeMux()
	handler.HandleFunc("/ws/threads", func(w http.ResponseWriter, r *http.Request) {
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer socket.CloseNow()
		// Drop only the local socket after receiving the test message.
		_, _, _ = socket.Read(r.Context())
	})
	body := "[" + strings.Repeat(" ", 4096) + "]"
	handler.HandleFunc("/api/threads", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		_, _ = w.Write([]byte(body))
	})
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	relay := newMockRelay(t)
	client := startClient(t, ClientConfig{
		ServerURL: relay.srv.URL, ConnectCode: "recovery", E2E: true, LocalAddr: strings.TrimPrefix(srv.URL, "http://"),
	}, fastTiming)
	agent := relay.accept(t)
	agent.register(t, 2)
	waitState(t, client, "connected")
	phone := openPhone(t, agent, "tun", "recovery")
	var tag string
	for i := 0; i < 2; i++ {
		phone.s.SendFrame(frameOf("t", "wopen", "id", "threads", "path", "/ws/threads"))
		if phone.next(t, "wopened").Val("id") != "threads" {
			t.Fatal("wrong subscription opened")
		}
		h := jsonx.NewObject()
		h.Set(ETagRequestHeader, "1")
		h.Set(GzipRequestHeader, "1")
		if tag != "" {
			h.Set("if-none-match", tag)
		}
		phone.s.SendFrame(frameOf("t", "hreq", "id", strconv.Itoa(i), "method", "GET", "path", "/api/threads?fields=list", "headers", h))
		response := phone.next(t, "hres")
		headers, _ := jsonx.AsObject(response.Val("headers"))
		if i == 0 {
			tag = headerString(headers, "etag")
			if tag == "" || response.Val("status") != 200.0 || headerString(headers, "content-encoding") != "gzip" {
				t.Fatal("missing initial compressed baseline")
			}
			phone.next(t, "hchunk")
			phone.next(t, "hend")
			phone.s.SendFrame(frameOf("t", "wmsg", "id", "threads", "s", "close"))
			if phone.next(t, "wclose").Val("id") != "threads" {
				t.Fatal("wrong subscription closed")
			}
			continue
		}
		if response.Val("status") != 304.0 || headerString(headers, "etag") != tag || headerString(headers, "content-encoding") != "" {
			t.Fatal("revalidation failed")
		}
		phone.next(t, "hend")
		if client.Status().ActiveTunnels != 1 {
			t.Fatal("outer tunnel replaced")
		}
	}
}
