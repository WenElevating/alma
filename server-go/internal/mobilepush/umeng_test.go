package mobilepush

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/umengpush"
)

const (
	umengTok  = "Artfws9cl-LCHHo0BDhcFCXavttflFE23wEfEgBG8Yks"
	umengApp  = "APPKEY"
	umengSec  = "SECRET"
	umengDesk = "11111111-2222-4333-8444-555555555555"
	umengURL  = "https://msgapi.umeng.com/api/send"
)

type umengCall struct {
	url  string
	body string
}

type captureRT struct {
	mu    sync.Mutex
	calls []umengCall
}

func (c *captureRT) RoundTrip(r *http.Request) (*http.Response, error) {
	b, _ := io.ReadAll(r.Body)
	c.mu.Lock()
	c.calls = append(c.calls, umengCall{url: r.URL.String(), body: string(b)})
	c.mu.Unlock()
	return &http.Response{
		StatusCode: 200,
		Body:       io.NopCloser(strings.NewReader(`{"ret":"SUCCESS","data":{"msg_id":"m1"}}`)),
		Header:     make(http.Header),
	}, nil
}

func (c *captureRT) snapshot() []umengCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]umengCall(nil), c.calls...)
}

func TestRegisterUmengProvider(t *testing.T) {
	f := setup(t)
	const post = "/api/mobile/push-devices"
	f.want(t, "POST", post, `{"token":"`+umengTok+`","platform":"android","provider":"umeng","deviceId":"push-device-0001"}`, 200,
		`{"ok":true,"environment":"production","pushCapable":false}`)
	var provider, platform string
	if err := f.db.QueryRow(`SELECT provider, platform FROM mobile_push_devices WHERE token = ?`, umengTok).Scan(&provider, &platform); err != nil || provider != "umeng" || platform != "android" {
		t.Fatalf("row provider=%q platform=%q err=%v", provider, platform, err)
	}

	// Error order and messages match Node.
	f.want(t, "POST", post, `{"token":"`+umengTok+`","platform":"android","provider":"nope"}`, 400, `{"error":"Unsupported provider"}`)
	f.want(t, "POST", post, `{"token":"`+umengTok+`","platform":"ios","provider":"umeng"}`, 400, `{"error":"Unsupported platform"}`)
	f.want(t, "POST", post, `{"token":"short","platform":"android","provider":"umeng"}`, 400, `{"error":"Invalid device token"}`)

	// GET exposes the provider; DELETE accepts the Umeng token's case.
	f.want(t, "GET", post, "", 200, `{"devices":[{"token":"Artfws9c","platform":"android","provider":"umeng","environment":"production","deviceId":"push-device-0001","deviceName":null,"appVersion":null,"createdAt":"2026-09-21T10:00:00.000Z","updatedAt":"2026-09-21T10:00:00.000Z"}],"pushCapable":false}`)
	f.want(t, "DELETE", post+"/"+umengTok, "", 200, `{"ok":true,"removed":true}`)
}

func TestNotifyRoutesUmengAndKeepsRelay(t *testing.T) {
	f := setup(t)
	ctx := context.Background()
	rt := &captureRT{}
	umeng := &umengpush.Sender{
		Config:   &umengpush.Config{AppKey: umengApp, AppMasterSecret: umengSec},
		Endpoint: umengURL,
		Client:   &http.Client{Transport: rt},
		Now:      func() time.Time { return time.Unix(1_800_000_000, 0) },
		Logf:     func(string, ...any) {},
	}
	var relay []*jsonx.Object
	s := &Sender{
		DB:         func() *sql.DB { return f.db },
		Send:       func(frame *jsonx.Object) bool { relay = append(relay, frame); return true },
		PairingKey: func() string { return "abcd1234abcd1234" },
		DesktopID:  func() string { return umengDesk },
		Umeng:      umeng,
	}
	f.want(t, "POST", "/api/mobile/push-devices", `{"token":"`+umengTok+`","platform":"android","provider":"umeng"}`, 200, `{"ok":true,"environment":"production","pushCapable":false}`)

	frame, err := s.Notify(ctx, Content{ThreadID: "t1", Title: "My thread", Body: "Hello world", Kind: "question", Data: [][2]string{{"requestId", "r1"}}})
	if err != nil || frame != nil || len(relay) != 0 {
		t.Fatalf("umeng-only notify: frame=%v err=%v relay=%d", frame, err, len(relay))
	}
	umeng.WaitIdle()
	calls := rt.snapshot()
	if len(calls) != 1 {
		t.Fatalf("calls %d", len(calls))
	}
	wantSign := umengpush.Sign(umengURL, calls[0].body, umengSec)
	if !strings.HasSuffix(calls[0].url, "?sign="+wantSign) {
		t.Fatalf("url %s want sign %s", calls[0].url, wantSign)
	}
	var body struct {
		Type         string `json:"type"`
		DeviceTokens string `json:"device_tokens"`
		Payload      struct {
			DisplayType string            `json:"display_type"`
			Body        map[string]string `json:"body"`
			Extra       map[string]string `json:"extra"`
		} `json:"payload"`
	}
	if err := json.Unmarshal([]byte(calls[0].body), &body); err != nil {
		t.Fatal(err)
	}
	if body.Type != "unicast" || body.DeviceTokens != umengTok || body.Payload.DisplayType != "notification" {
		t.Fatalf("body %s", calls[0].body)
	}
	if body.Payload.Body["title"] != "My thread" || body.Payload.Body["text"] != "Hello world" || body.Payload.Body["after_open"] != "go_app" {
		t.Fatalf("payload body %s", calls[0].body)
	}
	if body.Payload.Extra["threadId"] != "t1" || body.Payload.Extra["kind"] != "question" ||
		body.Payload.Extra["requestId"] != "r1" || body.Payload.Extra["desktopId"] != umengDesk || body.Payload.Extra["mac"] != "abcd1234abcd1234" {
		t.Fatalf("extra %+v", body.Payload.Extra)
	}

	// Prefs: needs drops a reply, quiet turns sound off for a question.
	if _, err := f.db.Exec(`UPDATE mobile_push_devices SET notify_prefs = ? WHERE token = ?`,
		`{"level":"needs","sound":false,"batch":0,"mirrors":[],"lang":"en"}`, umengTok); err != nil {
		t.Fatal(err)
	}
	s.Notify(ctx, Content{ThreadID: "t1", Title: "T", Body: "B", Kind: "reply"})
	umeng.WaitIdle()
	if len(rt.snapshot()) != 1 {
		t.Fatal("needs sent a reply")
	}
	s.Notify(ctx, Content{ThreadID: "t1", Title: "T", Body: "B", Kind: "question"})
	umeng.WaitIdle()
	calls = rt.snapshot()
	if len(calls) != 2 || !strings.Contains(calls[1].body, `"play_sound":"false"`) {
		t.Fatalf("quiet question: %v", calls)
	}

	// Mixed: the APNs phone still goes through the relay frame.
	seedDevice(t, f.db, tokA, "ios", "production", "2026-01-01T00:00:00.000Z")
	relay = nil
	frame, err = s.Notify(ctx, Content{ThreadID: "t1", Title: "T", Body: "B", Kind: "reply"})
	umeng.WaitIdle()
	if err != nil || frame == nil || len(relay) != 1 {
		t.Fatalf("mixed notify: frame=%v err=%v relay=%d", frame, err, len(relay))
	}
	n, _ := jsonx.AsObject(frame.Val("notifications").([]any)[0])
	if n.Val("token") != tokA {
		t.Fatalf("relay notification %s", jsonx.Marshal(frame))
	}
}
