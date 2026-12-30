package mobilerelay

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/yetone/alma/server-go/internal/diagreport"
	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/router"
)

// What the tunnel marks (markTunnel) is what the diagnostic report routes
// trust (FromPhone, PairingOf): a phone's tunnel stores a report, another
// pairing cannot touch it, and a request without the marks is refused. The
// marks travel over real HTTP, the way they do to the local server.
func TestTunnelMarksCarryTheDiagnosticReport(t *testing.T) {
	reg := router.New("")
	diagreport.Register(reg, diagreport.Config{DataDir: t.TempDir(),
		FromPhone: func(r *http.Request) bool { return FromPhone(r, "") },
		Owner:     PairingOf})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rt := reg.Lookup(r)
		if rt == nil {
			http.NotFound(w, r)
			return
		}
		body, over, err := httpx.ReadBody(r, httpx.BodyLimit)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = rt.Handler(w, r, body, over)
	}))
	defer srv.Close()

	const report = "/api/diagnostics/report"
	send := func(marks func(http.Header), method, path string, v any) (int, map[string]any) {
		t.Helper()
		var rd io.Reader
		if v != nil {
			b, _ := json.Marshal(v)
			rd = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, srv.URL+path, rd)
		if err != nil {
			t.Fatal(err)
		}
		if v != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if marks != nil {
			marks(req.Header)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, _ := io.ReadAll(resp.Body)
		var out map[string]any
		_ = json.Unmarshal(data, &out)
		return resp.StatusCode, out
	}
	const line = "{\"code\":\"tunnel.line\"}\n"
	sum := sha256.Sum256([]byte(line))
	begin := map[string]any{"phase": "begin", "manifest": map[string]any{
		"schema": 1, "idempotency_key": "tunnel-marks-0001", "created_at": "2026-11-14T09:00:00.000Z", "reason": "manual",
		"sections": []any{map[string]any{"name": "app.log", "encoding": "utf8", "bytes": len(line), "sha256": hex.EncodeToString(sum[:]), "chunks": 1}},
		"app":      map[string]any{"version": "0.7.70+241", "protocol": "1.37", "platform": "android", "debug": false},
	}}

	// Nothing a local script could send gets in.
	for _, marks := range []func(http.Header){
		nil,
		func(h http.Header) { h.Set(PhoneProofHeader, "forged"); h.Set(PairingHeader, "forged") },
		func(h http.Header) { markTunnel(h, false, "pairing-code-a") }, // the team host's tunnel
	} {
		if code, out := send(marks, http.MethodPost, report, begin); code != http.StatusForbidden || codeOf(out) != "FORBIDDEN" {
			t.Fatalf("unmarked: %d %v", code, out)
		}
	}

	// A phone's tunnel that knows its pairing code.
	phone := func(h http.Header) {
		h.Set(PhoneProofHeader, "forged")
		h.Set(PairingHeader, "forged")
		markTunnel(h, true, "pairing-code-a")
	}
	code, out := send(phone, http.MethodPost, report, begin)
	if code != http.StatusOK {
		t.Fatalf("begin: %d %v", code, out)
	}
	id, _ := out["report_id"].(string)
	chunk := map[string]any{"phase": "chunk", "report_id": id, "section": "app.log", "index": 0,
		"sha256": hex.EncodeToString(sum[:]), "text": line}
	if code, out := send(phone, http.MethodPost, report, chunk); code != http.StatusOK {
		t.Fatalf("chunk: %d %v", code, out)
	}
	if code, out := send(phone, http.MethodPost, report, map[string]any{"phase": "commit", "report_id": id}); code != http.StatusOK {
		t.Fatalf("commit: %d %v", code, out)
	}
	// Another pairing cannot cancel it, even knowing the id.
	other := func(h http.Header) { markTunnel(h, true, "pairing-code-b") }
	if code, out := send(other, http.MethodPost, report, map[string]any{"phase": "abort", "report_id": id}); code != http.StatusForbidden {
		t.Fatalf("another pairing: %d %v", code, out)
	}
	// This computer lists it under the pairing that sent it.
	code, out = send(nil, http.MethodGet, "/api/diagnostics/reports", nil)
	if code != http.StatusOK {
		t.Fatalf("list: %d %v", code, out)
	}
	items, _ := out["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("items: %v", out)
	}
	if owner := items[0].(map[string]any)["owner"]; owner != PairingFingerprint("pairing-code-a") {
		t.Fatalf("owner %v, want the pairing's fingerprint", owner)
	}
}

func codeOf(out map[string]any) string {
	e, _ := out["error"].(map[string]any)
	code, _ := e["code"].(string)
	return code
}
