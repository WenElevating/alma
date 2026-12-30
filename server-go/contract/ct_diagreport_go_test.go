//go:build contract

package contract

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"testing"
)

// The diagnostic report routes are the Go server's alone
// (internal/diagreport): a paired phone's tunnel is the only way in, and a
// program on this computer is the only one that may list. Over the tunnel
// the phone sees the status and a small JSON body, so both are pinned here.
// A local script's forged marks are refused on both sides of that line.
func TestDiagReportRoutesAreTheTunnels(t *testing.T) {
	if ctServer() != "go" {
		t.Skip("the diagnostic report routes exist in the Go server only")
	}
	c := newClient(t)
	c.hdr.Set("X-Alma-Phone-Proof", "forged")
	c.hdr.Set("X-Alma-Pairing", "00000000000000000000000000000000")

	begin := map[string]any{"phase": "begin", "manifest": map[string]any{
		"schema": 1, "idempotency_key": "ct-diagreport-0001", "created_at": "2026-11-14T09:00:00.000Z", "reason": "manual",
		"sections": []any{map[string]any{"name": "app.log", "encoding": "utf8", "bytes": 1, "sha256": hexOf("x"), "chunks": 1}},
		"app":      map[string]any{"version": "0.0.0+ct", "protocol": "1.37", "platform": "android", "debug": false},
	}}
	for _, body := range []map[string]any{
		begin,
		{"phase": "abort", "report_id": "no-such-report"},
	} {
		r := c.post("/api/diagnostics/report", body).Want(403)
		assertShape(t, "POST /api/diagnostics/report", r.Obj(), obj{"error": obj{"code": "FORBIDDEN", "message": "string"}})
	}
	c.get("/api/diagnostics/host-log").Want(403)
	// The forgeries do not hide the reports from this computer either.
	assertShape(t, "GET /api/diagnostics/reports", c.get("/api/diagnostics/reports").Want(200).Obj(),
		obj{"items": arr{obj{"report_id": "string", "created_at": "string", "reason": "string", "owner": "string",
			"received_at": "number", "bytes": "number", "sections": arr{obj{"name": "string", "bytes": "number"}},
			"written_to": "string"}}})
}

// The full round trip needs the server's own proof, a secret of its
// process that the harness does not hand out; ALMA_CT_PHONE_PROOF runs it.
func TestDiagReportRoundTrip(t *testing.T) {
	if ctServer() != "go" {
		t.Skip("the diagnostic report routes exist in the Go server only")
	}
	proof := os.Getenv("ALMA_CT_PHONE_PROOF")
	if proof == "" {
		t.Skip("set ALMA_CT_PHONE_PROOF to the server's proof to run the round trip")
	}
	c := newClient(t)
	c.hdr.Set("X-Alma-Phone-Proof", proof)
	c.hdr.Set("X-Alma-Pairing", hexOf("ct-pairing")[:32])
	const line = "{\"code\":\"ct.line\"}\n"
	text := ""
	for i := 0; i < 3; i++ {
		text += line
	}
	begin := c.post("/api/diagnostics/report", map[string]any{"phase": "begin", "manifest": map[string]any{
		"schema": 1, "idempotency_key": "ct-diagreport-roundtrip", "created_at": "2026-11-14T09:00:00.000Z", "reason": "manual",
		"sections": []any{map[string]any{"name": "app.log", "encoding": "utf8", "bytes": len(text), "sha256": hexOf(text), "chunks": 3, "lines": 3}},
		"app":      map[string]any{"version": "0.0.0+ct", "protocol": "1.37", "platform": "android", "debug": false},
	}}).Want(200)
	id := str(begin.Obj()["report_id"])
	assertShape(t, "begin", begin.Obj(), obj{"report_id": "string", "max_chunk_bytes": 98304, "received": arr{}})
	for i := 0; i < 3; i++ {
		chunk := c.post("/api/diagnostics/report", map[string]any{"phase": "chunk", "report_id": id, "section": "app.log",
			"index": i, "sha256": hexOf(line), "text": line}).Want(200)
		assertShape(t, "chunk", chunk.Obj(), obj{"received": float64(i)})
	}
	// The same begin is a resume: the same id, every chunk already there.
	again := c.post("/api/diagnostics/report", map[string]any{"phase": "begin", "manifest": map[string]any{
		"schema": 1, "idempotency_key": "ct-diagreport-roundtrip", "created_at": "2026-11-14T09:00:00.000Z", "reason": "manual",
		"sections": []any{map[string]any{"name": "app.log", "encoding": "utf8", "bytes": len(text), "sha256": hexOf(text), "chunks": 3, "lines": 3}},
		"app":      map[string]any{"version": "0.0.0+ct", "protocol": "1.37", "platform": "android", "debug": false},
	}}).Want(200)
	if got := str(again.Obj()["report_id"]); got != id {
		t.Fatalf("resume made another report: %s, want %s", got, id)
	}
	assertShape(t, "resume", again.Obj(), obj{"received": arr{obj{"section": "app.log", "index": "number"}}})

	stored := c.post("/api/diagnostics/report", map[string]any{"phase": "commit", "report_id": id}).Want(200)
	assertShape(t, "commit", stored.Obj(), obj{"report_id": id, "written_to": "string", "bytes": float64(len(text)),
		"sections": arr{obj{"name": "app.log", "bytes": float64(len(text))}}})
	// This computer sees it; the tunnel that owns it can cancel nothing now.
	c.hdr = http.Header{}
	c.get("/api/diagnostics/reports").Want(200)
	// A bad phase is a 400 with the code, a malformed body a 400 as well.
	c.hdr.Set("X-Alma-Phone-Proof", proof)
	assertShape(t, "bad phase", c.post("/api/diagnostics/report", map[string]any{"phase": "delete", "report_id": id}).Want(400).Obj(),
		obj{"error": obj{"code": "INVALID_REQUEST", "message": "string"}})
}

func hexOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}
