package mobilepush

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/completionqueue"
	"github.com/yetone/alma/server-go/internal/umengpush"
)

func TestCompletionRestartAndTokenRotation(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	if _, err := f.db.Exec(completionqueue.SQL["schema"]); err != nil {
		t.Fatal(err)
	}
	f.want(t, "POST", "/api/mobile/push-devices", `{"token":"`+umengTok+`","platform":"android","provider":"umeng","deviceId":"push-device-0001"}`, 200,
		`{"ok":true,"environment":"production","pushCapable":false}`)
	rt := &captureRT{}
	now := time.Unix(1_800_000_000, 0)
	open := func() *Sender {
		return &Sender{DB: func() *sql.DB { return f.db }, DesktopID: func() string { return umengDesk }, Now: func() time.Time { return now },
			Umeng: &umengpush.Sender{Config: &umengpush.Config{AppKey: umengApp, AppMasterSecret: umengSec}, Client: &http.Client{Transport: rt}, Now: func() time.Time { return now }}}
	}
	add := func(turn string) {
		if _, err := open().Notify(ctx, Content{Kind: "reply", Title: "private", Body: "secret", ThreadID: "thread", Completion: &CompletionRoute{TurnID: turn}}); err != nil {
			t.Fatal(err)
		}
	}
	add("one")
	if _, err := f.db.Exec("UPDATE mobile_push_devices SET token=?", umengTok+"1"); err != nil {
		t.Fatal(err)
	}
	add("one")
	drain := func() {
		if _, err := open().drainCompletions(ctx); err != nil {
			t.Fatal(err)
		}
	}
	drain()
	calls := rt.snapshot()
	if len(calls) != 1 || strings.Contains(calls[0].body, "private") || strings.Contains(calls[0].body, "secret") || !strings.Contains(calls[0].body, umengTok+"1") || !strings.Contains(calls[0].body, "expire_time") {
		t.Fatalf("calls %+v", calls)
	}
	var id string
	if err := f.db.QueryRow("SELECT msg_id FROM mobile_completion_outbox WHERE state='accepted'").Scan(&id); err != nil || id != "m1" {
		t.Fatalf("id=%q err=%v", id, err)
	}
	add("expired")
	now = now.Add(16 * time.Minute)
	drain()
	add("removed")
	if _, err := f.db.Exec("DELETE FROM mobile_push_devices"); err != nil {
		t.Fatal(err)
	}
	drain()
	if len(rt.snapshot()) != 1 {
		t.Fatal("expired/revoked notification escaped")
	}
}

// A process can die just after U-Push receives the body. Never retry a
// timeout, a malformed response, or a stale in-flight claim after restart.
func TestCompletionWorkerRetryAndUnknown(t *testing.T) {
	f := setup(t)
	if _, err := f.db.Exec(completionqueue.SQL["schema"]); err != nil {
		t.Fatal(err)
	}
	f.want(t, "POST", "/api/mobile/push-devices", `{"token":"`+umengTok+`","platform":"android","provider":"umeng","deviceId":"push-device-0001"}`, 200,
		`{"ok":true,"environment":"production","pushCapable":false}`)
	var requests atomic.Int32
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch requests.Add(1) {
		case 1:
			w.WriteHeader(503)
			_, _ = w.Write([]byte(`{"ret":"FAIL"}`))
		case 2:
			_, _ = w.Write([]byte("incomplete"))
		default:
			_, _ = w.Write([]byte(`{"ret":"SUCCESS"}`))
		}
	}))
	defer fake.Close()
	now := time.Now()
	s := &Sender{DB: func() *sql.DB { return f.db }, Now: func() time.Time { return now }, Umeng: &umengpush.Sender{
		Config: &umengpush.Config{AppKey: umengApp, AppMasterSecret: umengSec}, Endpoint: fake.URL, Client: fake.Client(),
	}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	add := func(turn string) {
		t.Helper()
		_, err := s.Notify(ctx, Content{Kind: "reply", Body: "ok", ThreadID: "thread", Completion: &CompletionRoute{TurnID: turn}})
		if err != nil {
			t.Fatal(err)
		}
	}
	drain := func() {
		t.Helper()
		if _, err := s.drainCompletions(ctx); err != nil {
			t.Fatal(err)
		}
	}
	add("a")
	drain()
	drain()
	if requests.Load() != 1 {
		t.Fatal("missing backoff")
	}
	now = now.Add(6 * time.Second)
	drain()
	add("interrupted")
	if _, err := f.db.Exec("UPDATE mobile_completion_outbox SET state='sending' WHERE turn_id='interrupted'"); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	drain()
	var unknown int
	if err := f.db.QueryRow("SELECT count(*) FROM mobile_completion_outbox WHERE state='unknown'").Scan(&unknown); err != nil || unknown != 2 || requests.Load() != 2 {
		t.Fatalf("unknown=%d requests=%d err=%v", unknown, requests.Load(), err)
	}

	// A fresh job wakes the idle worker, and shutdown cancels its wait.
	done := make(chan struct{})
	go func() { defer close(done); s.RunCompletions(ctx) }()
	defer func() { cancel(); <-done }()
	add("b")
	until := time.Now().Add(3 * time.Second)
	for time.Now().Before(until) {
		var state string
		if err := f.db.QueryRow("SELECT state FROM mobile_completion_outbox WHERE turn_id='b'").Scan(&state); err != nil {
			t.Fatal(err)
		}
		if state == "accepted" && requests.Load() == 3 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("worker did not accept job")
}
