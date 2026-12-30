package umengpush

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testSecret = "SECRET"
	testAppKey = "APPKEY"
	testDeskID = "11111111-2222-4333-8444-555555555555"
)

var testMessage = Message{
	Title:     "My thread",
	Body:      "Hello world",
	Kind:      "question",
	ThreadID:  "t1",
	Data:      map[string]string{"requestId": "r1"},
	Mac:       "abcd1234abcd1234",
	DesktopID: testDeskID,
}

// Same goldens as electron/umeng-push.test.ts.
const goldenRequest = `{"appkey":"APPKEY","timestamp":"1800000000","type":"unicast","device_tokens":"TOKA","payload":{"display_type":"notification","body":{"ticker":"My thread","title":"My thread","text":"Hello world","after_open":"go_app","play_sound":"true","play_vibrate":"true","play_lights":"true"},"extra":{"threadId":"t1","kind":"question","desktopId":"11111111-2222-4333-8444-555555555555","mac":"abcd1234abcd1234","requestId":"r1"}},"production_mode":"true","description":"Alma notification"}`
const goldenSign = "ccee7146f10939294171cce5da93709f"

func TestGoldenMatchesNode(t *testing.T) {
	body, err := Marshal(BuildRequest(testMessage, []string{"TOKA"}, testAppKey, "1800000000"))
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != goldenRequest {
		t.Fatalf("request\n got %s\nwant %s", body, goldenRequest)
	}
	if got := Sign(DefaultEndpoint, string(body), testSecret); got != goldenSign {
		t.Fatalf("sign %s want %s", got, goldenSign)
	}
}

func TestPayloadVariants(t *testing.T) {
	msg := testMessage
	msg.Quiet = true
	msg.Mac = ""
	msg.DesktopID = ""
	msg.Data = map[string]string{"z": "1", "a": "2", "threadId": "spoof", "kind": "spoof"}
	req := BuildRequest(msg, []string{"A", "B"}, testAppKey, "1")
	if req.Type != "listcast" || req.DeviceTokens != "A,B" {
		t.Fatalf("listcast %+v", req)
	}
	if req.Payload.Body.PlaySound != "false" || req.Payload.Body.PlayVibrate != "false" || req.Payload.Body.PlayLights != "false" {
		t.Fatalf("quiet body %+v", req.Payload.Body)
	}
	extra := req.Payload.Extra
	var keys []string
	for _, kv := range extra {
		keys = append(keys, kv.Key)
	}
	if strings.Join(keys, ",") != "threadId,kind,a,z" {
		t.Fatalf("extra order %v", keys)
	}
	if extra[0].Value != "t1" || extra[1].Value != "question" {
		t.Fatalf("reserved keys overridden: %+v", extra)
	}
}

func TestConfigAndEndpoint(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ALMA_UMENG_PUSH_CONFIG", "")
	t.Setenv("ALMA_UMENG_PUSH_ENDPOINT", "")
	if LoadConfig(dir) != nil {
		t.Fatal("missing config loaded")
	}
	path := filepath.Join(dir, ConfigFile)
	if err := os.WriteFile(path, []byte(`{"appKey":" APP ","appMasterSecret":" s "}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := LoadConfig(dir)
	if cfg == nil || cfg.AppKey != "APP" || cfg.AppMasterSecret != "s" {
		t.Fatalf("config %+v", cfg)
	}
	if err := os.WriteFile(path, []byte(`{"appKey":"APP"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if LoadConfig(dir) != nil {
		t.Fatal("incomplete config loaded")
	}
	t.Setenv("ALMA_UMENG_PUSH_ENDPOINT", " http://127.0.0.1:1/send ")
	if got := EndpointFromEnv(); got != "http://127.0.0.1:1/send" {
		t.Fatalf("endpoint %q", got)
	}
}

func TestSenderBatchesAndSigns(t *testing.T) {
	type call struct {
		url, body string
	}
	mu := sync.Mutex{}
	var calls []call
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		calls = append(calls, call{r.URL.String(), string(b)})
		mu.Unlock()
		_, _ = w.Write([]byte(`{"ret":"SUCCESS","data":{"msg_id":"m1"}}`))
	}))
	defer srv.Close()
	s := &Sender{
		Config:   &Config{AppKey: testAppKey, AppMasterSecret: testSecret},
		Endpoint: srv.URL + "/api/send",
		Now:      func() time.Time { return time.Unix(1_800_000_000, 0) },
		Workers:  1,
		Logf:     func(string, ...any) {},
	}
	tokens := make([]string, MaxTokens+1)
	for i := range tokens {
		tokens[i] = fmt.Sprintf("t%03d", i)
	}
	s.Enqueue(tokens, testMessage)
	s.WaitIdle()
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != 2 {
		t.Fatalf("calls %d", len(calls))
	}
	if !strings.Contains(calls[0].body, `"type":"listcast"`) || !strings.Contains(calls[0].body, `"timestamp":"1800000000"`) {
		t.Fatalf("first body %s", calls[0].body)
	}
	if !strings.Contains(calls[1].body, `"type":"unicast"`) || !strings.Contains(calls[1].body, `"device_tokens":"t`+fmt.Sprintf("%03d", MaxTokens)+`"`) {
		t.Fatalf("second body %s", calls[1].body)
	}
	wantQuery := "?sign=" + Sign(s.Endpoint, calls[0].body, testSecret)
	if !strings.HasSuffix(calls[0].url, wantQuery) {
		t.Fatalf("url %s want suffix %s", calls[0].url, wantQuery)
	}
}

func TestSenderUnconfiguredWarnsOnceAndDoesNotSend(t *testing.T) {
	var logs []string
	fetched := 0
	s := &Sender{
		Client: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			fetched++
			return nil, fmt.Errorf("unexpected")
		})},
		Logf: func(format string, args ...any) { logs = append(logs, fmt.Sprintf(format, args...)) },
	}
	s.Enqueue([]string{"supersecrettoken"}, testMessage)
	s.Enqueue([]string{"supersecrettoken"}, testMessage)
	s.WaitIdle()
	if fetched != 0 || len(logs) != 1 || strings.Contains(logs[0], "supersecrettoken") {
		t.Fatalf("fetched=%d logs=%v", fetched, logs)
	}
	if s.Configured() {
		t.Fatal("configured without config")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestCompletionRetriesOnlyBeforeRequestOrOnExplicitRejection(t *testing.T) {
	for _, op := range []string{"dial", "write", "read"} {
		s := Sender{Config: &Config{AppKey: testAppKey, AppMasterSecret: testSecret},
			Logf: func(string, ...any) {},
			Client: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
				return nil, &net.OpError{Op: op, Net: "tcp", Err: io.ErrUnexpectedEOF}
			})},
		}
		r := s.SendCompletion(context.Background(), "token", testMessage)
		if r.Retryable != (op == "dial") || (op != "dial" && r.State != "unknown") {
			t.Fatalf("%s: %+v", op, r)
		}
	}
}

func TestSenderFailureDoesNotPanicAndHidesToken(t *testing.T) {
	var logs []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ret":"FAIL","data":"bad token"}`))
	}))
	defer srv.Close()
	s := &Sender{
		Config:   &Config{AppKey: testAppKey, AppMasterSecret: testSecret},
		Endpoint: srv.URL,
		Logf:     func(format string, args ...any) { logs = append(logs, fmt.Sprintf(format, args...)) },
	}
	s.Enqueue([]string{"supersecrettoken"}, testMessage)
	s.WaitIdle()
	if len(logs) != 1 || !strings.Contains(logs[0], "FAIL") || strings.Contains(logs[0], "supersecrettoken") {
		t.Fatalf("logs %v", logs)
	}
	down := &Sender{
		Config:   &Config{AppKey: testAppKey, AppMasterSecret: testSecret},
		Endpoint: "http://127.0.0.1:1/send",
		Client:   &http.Client{Timeout: 100 * time.Millisecond},
		Logf:     func(format string, args ...any) { logs = append(logs, fmt.Sprintf(format, args...)) },
	}
	down.Enqueue([]string{"TOKEN"}, testMessage)
	down.WaitIdle()
	if len(logs) < 2 || !strings.Contains(logs[len(logs)-1], "send failed") {
		t.Fatalf("logs %v", logs)
	}
}
