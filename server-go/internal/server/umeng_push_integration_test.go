package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/mobilepush"
	"github.com/yetone/alma/server-go/internal/nativepower"
	"github.com/yetone/alma/server-go/internal/nodechild"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/routetest"
	"github.com/yetone/alma/server-go/internal/umengpush"
)

const umengIntegrationSchema = `
CREATE TABLE mobile_push_devices (token TEXT PRIMARY KEY, platform TEXT NOT NULL DEFAULT 'ios', provider TEXT, environment TEXT NOT NULL DEFAULT 'production',
    device_name TEXT, app_version TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, device_id TEXT, notify_prefs TEXT);
CREATE TABLE mobile_revoked_devices (key TEXT PRIMARY KEY, device_name TEXT, revoked_at TEXT NOT NULL);
CREATE TABLE chat_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL);
CREATE TABLE chat_messages (id TEXT PRIMARY KEY, message TEXT, metadata TEXT);
CREATE TABLE channel_mappings (id TEXT PRIMARY KEY, thread_id TEXT, is_active INTEGER, attached INTEGER NOT NULL DEFAULT 0);
`

const umengIntegrationToken = "Artfws9cl-LCHHo0BDhcFCXavttflFE23wEfEgBG8Yks"

// TestUmengReplyNotifyIntegration goes through the real route, SQLite row,
// reply policy and HTTP client, against a local fake Umeng endpoint.
func TestUmengReplyNotifyIntegration(t *testing.T) {
	t.Setenv("ALMA_USER_DATA_DIR", t.TempDir())
	t.Setenv("ALMA_MOBILE_PUSH_IGNORE_IDLE", "1")
	ctx := context.Background()
	db := routetest.DB(t, umengIntegrationSchema)

	// Register the phone through the real mobile push route.
	reg := router.New("")
	(&mobilepush.Service{
		DB:     func() *sql.DB { return db },
		Status: func(context.Context) (mobilepush.Status, error) { return mobilepush.Status{Ready: true}, nil },
		Now:    func() string { return "2026-09-21T10:00:00.000Z" },
	}).Register(reg)
	routetest.Want(t, reg, "POST", "/api/mobile/push-devices",
		`{"token":"`+umengIntegrationToken+`","platform":"android","provider":"umeng","deviceId":"push-device-0001","appVersion":"0.7.70+241"}`, 200)
	var provider, platform string
	if err := db.QueryRow(`SELECT provider, platform FROM mobile_push_devices WHERE token = ?`, umengIntegrationToken).Scan(&provider, &platform); err != nil || provider != "umeng" || platform != "android" {
		t.Fatalf("stored row provider=%q platform=%q err=%v", provider, platform, err)
	}
	if _, err := db.Exec(`INSERT INTO chat_threads (id, title) VALUES ('t1', '  Trip plan ')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO chat_messages (id, message) VALUES ('m1', ?)`, `{"parts":[{"type":"text","text":"  Booked the train.\n \nDetails"}]}`); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var gotURL, gotBody string
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotURL, gotBody = r.URL.String(), string(b)
		mu.Unlock()
		_, _ = w.Write([]byte(`{"ret":"SUCCESS","data":{"msg_id":"m1"}}`))
	}))
	defer fake.Close()

	s := &Server{Child: nodechild.New(nodechild.Config{Lazy: true}), db: db, NativePower: &nativepower.Service{}}
	relaySent := 0
	s.Push = &mobilepush.Sender{
		DB:         s.DB,
		Send:       func(*jsonx.Object) bool { relaySent++; return true },
		PairingKey: func() string { return "abcd1234abcd1234" },
		DesktopID:  func() string { return "11111111-2222-4333-8444-555555555555" },
		Umeng: &umengpush.Sender{
			Config:   &umengpush.Config{AppKey: "APPKEY", AppMasterSecret: "SECRET"},
			Endpoint: fake.URL + "/api/send",
			Client:   fake.Client(),
			Now:      func() time.Time { return time.Unix(1_800_000_000, 0) },
			Logf:     func(string, ...any) {},
		},
	}

	if err := s.replyNotifyGo(ctx, db, "t1", "m1", ""); err != nil {
		t.Fatal(err)
	}
	s.Push.Umeng.WaitIdle()
	if relaySent != 0 {
		t.Fatalf("relay sent %d", relaySent)
	}
	mu.Lock()
	url, body := gotURL, gotBody
	mu.Unlock()
	if body == "" {
		t.Fatal("no Umeng request")
	}
	if want := "?sign=" + umengpush.Sign(fake.URL+"/api/send", body, "SECRET"); !strings.HasSuffix(url, want) {
		t.Fatalf("url %s want suffix %s", url, want)
	}
	var req struct {
		AppKey       string `json:"appkey"`
		Type         string `json:"type"`
		DeviceTokens string `json:"device_tokens"`
		Payload      struct {
			DisplayType string `json:"display_type"`
			Body        struct {
				Title string `json:"title"`
				Text  string `json:"text"`
			} `json:"body"`
			Extra map[string]string `json:"extra"`
		} `json:"payload"`
	}
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatal(err)
	}
	if req.AppKey != "APPKEY" || req.Type != "unicast" || req.DeviceTokens != umengIntegrationToken {
		t.Fatalf("request %s", body)
	}
	if req.Payload.DisplayType != "notification" || req.Payload.Body.Title != "Trip plan" || req.Payload.Body.Text != "Booked the train." {
		t.Fatalf("payload %s", body)
	}
	if req.Payload.Extra["threadId"] != "t1" || req.Payload.Extra["kind"] != "reply" ||
		req.Payload.Extra["desktopId"] != "11111111-2222-4333-8444-555555555555" ||
		req.Payload.Extra["mac"] != "abcd1234abcd1234" {
		t.Fatalf("extra %+v", req.Payload.Extra)
	}
}
