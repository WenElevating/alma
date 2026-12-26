package mobilehost

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// TestOwnerCallPairingFlow drives the pairing owner RPCs against a fake host
// over loopback HTTP: openPairing (with the LAN endpoint from /panel/session),
// pending/approve/reject, devices/revoke, the dsh-pair URI encoding and the
// error-code mapping.
func TestOwnerCallPairingFlow(t *testing.T) {
	const token = "owner-secret"
	const endpoint = "https://192.168.1.5:54884"
	var mu sync.Mutex
	var calls []string
	var bodies []map[string]any
	failNext := false

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/panel/session":
			if r.Header.Get("Authorization") != "Bearer "+token {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			_, _ = w.Write([]byte(`{"endpoint":"` + endpoint + `"}`))
		case "/dsh-remote/api/mobile.v1/openPairing",
			"/dsh-remote/api/mobile.v1/pendingPairings",
			"/dsh-remote/api/mobile.v1/approvePairing",
			"/dsh-remote/api/mobile.v1/rejectPairing",
			"/dsh-remote/api/mobile.v1/devices",
			"/dsh-remote/api/mobile.v1/revokeDevice":
			if got := r.Header.Get("Authorization"); got != "Bearer "+token {
				t.Errorf("authorization = %q", got)
			}
			method := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode %s body: %v", method, err)
			}
			mu.Lock()
			calls = append(calls, method)
			bodies = append(bodies, body)
			fail := failNext
			failNext = false
			mu.Unlock()
			if fail {
				_, _ = w.Write([]byte(`{"type":"server-response","rpcId":"alma-settings","result":{"ok":false,"error":{"code":"PAIRING_EXPIRED"}}}`))
				return
			}
			var value string
			switch method {
			case "openPairing":
				value = `{"pairing_id":"p-1","expires_at":1798250999000,"ttl_ms":120000,"manual_code":"ABCD-EFGH","confirm_code":"42","challenge":"chal-1","qr":{"version":1,"endpoint":"` + endpoint + `","pairing_id":"p-1","challenge":"chal-1","expires_at":1798250999000,"tls_fp":"sha256:abcd"}}`
			case "pendingPairings":
				value = `{"items":[{"request_id":"r-1","name":"Pixel 9","fingerprint":"fp-1","expires_at":1798250999000}]}`
			case "approvePairing":
				value = `{"approved":true}`
			case "rejectPairing":
				value = `{"rejected":true}`
			case "devices":
				value = `{"items":[{"device_id":"d-1","name":"Pixel 9","scopes":["read.session"],"workspace_ids":[],"created_at":1798250000000}]}`
			case "revokeDevice":
				value = `{"revoked":true}`
			}
			_, _ = w.Write([]byte(`{"type":"server-response","rpcId":"alma-settings","result":{"ok":true,"value":` + value + `}}`))
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	parsed, err := url.Parse(server.URL)
	if err != nil {
		t.Fatalf("parse server url: %v", err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatalf("server port: %v", err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "owner-token"), []byte(token+"\n"), 0o600); err != nil {
		t.Fatalf("write owner-token: %v", err)
	}
	h := &Host{opts: Options{DataDir: dir}, client: server.Client(), state: "running", port: port}
	ctx := context.Background()

	descriptor, err := h.OpenPairing(ctx)
	if err != nil {
		t.Fatalf("OpenPairing: %v", err)
	}
	if descriptor.PairingID != "p-1" || descriptor.ManualCode != "ABCD-EFGH" || descriptor.ConfirmCode != "42" {
		t.Fatalf("descriptor = %+v", descriptor)
	}
	if descriptor.ExpiresAt != 1798250999000 || descriptor.TTLMs != 120000 {
		t.Fatalf("descriptor timing = %+v", descriptor)
	}
	if descriptor.Qr.TLSFp != "sha256:abcd" || descriptor.Qr.Endpoint != endpoint {
		t.Fatalf("descriptor qr = %+v", descriptor.Qr)
	}

	// The URI is what the phone's pair_qr.dart parses: scheme dsh-pair, host v1.
	uri, err := url.Parse(descriptor.URI())
	if err != nil {
		t.Fatalf("parse pairing uri: %v", err)
	}
	if uri.Scheme != "dsh-pair" || uri.Host != "v1" {
		t.Fatalf("uri = %s", descriptor.URI())
	}
	query := uri.Query()
	want := map[string]string{
		"endpoint":   endpoint,
		"pairing_id": "p-1",
		"challenge":  "chal-1",
		"expires_at": "1798250999000",
		"tls_fp":     "sha256:abcd",
	}
	for key, value := range want {
		if query.Get(key) != value {
			t.Errorf("uri %s = %q, want %q (uri %s)", key, query.Get(key), value, descriptor.URI())
		}
	}
	if query.Has("relay") {
		t.Errorf("uri should omit relay: %s", descriptor.URI())
	}

	// openPairing carried the /panel/session endpoint in the request envelope.
	mu.Lock()
	openBody := bodies[0]
	mu.Unlock()
	if openBody["type"] != "client-request" || openBody["method"] != "mobile.v1/openPairing" {
		t.Fatalf("openPairing envelope = %v", openBody)
	}
	payload, _ := openBody["payload"].(map[string]any)
	args, _ := payload["args"].(map[string]any)
	request, _ := args["request"].(map[string]any)
	if request["endpoint"] != endpoint {
		t.Fatalf("openPairing endpoint = %v", request["endpoint"])
	}

	pending, err := h.PendingPairings(ctx)
	if err != nil || len(pending) != 1 || pending[0].Name != "Pixel 9" || pending[0].RequestID != "r-1" {
		t.Fatalf("PendingPairings = %+v, %v", pending, err)
	}
	if err := h.ApprovePairing(ctx, "r-1", "full"); err != nil {
		t.Fatalf("ApprovePairing: %v", err)
	}
	mu.Lock()
	approveBody := bodies[len(bodies)-1]
	mu.Unlock()
	approvePayload := approveBody["payload"].(map[string]any)["args"].(map[string]any)["request"].(map[string]any)
	if approvePayload["request_id"] != "r-1" || approvePayload["preset"] != "full" || approvePayload["workspace_scope"] != "all" {
		t.Fatalf("approvePairing request = %v", approvePayload)
	}
	if err := h.RejectPairing(ctx, "r-1"); err != nil {
		t.Fatalf("RejectPairing: %v", err)
	}
	devices, err := h.Devices(ctx)
	if err != nil || len(devices) != 1 || devices[0].DeviceID != "d-1" || devices[0].Name != "Pixel 9" {
		t.Fatalf("Devices = %+v, %v", devices, err)
	}
	if err := h.RevokeDevice(ctx, "d-1"); err != nil {
		t.Fatalf("RevokeDevice: %v", err)
	}
	mu.Lock()
	revokeBody := bodies[len(bodies)-1]
	mu.Unlock()
	revokePayload := revokeBody["payload"].(map[string]any)["args"].(map[string]any)["request"].(map[string]any)
	if revokePayload["device_id"] != "d-1" {
		t.Fatalf("revokeDevice request = %v", revokePayload)
	}

	// A failed owner RPC surfaces its protocol code.
	mu.Lock()
	failNext = true
	mu.Unlock()
	if _, err := h.PendingPairings(ctx); err == nil || !strings.Contains(err.Error(), "PAIRING_EXPIRED") {
		t.Fatalf("expected PAIRING_EXPIRED error, got %v", err)
	}

	// A stopped host fails fast.
	h.state = "stopped"
	if _, err := h.PendingPairings(ctx); err == nil {
		t.Fatal("PendingPairings on a stopped host succeeded")
	}
}
