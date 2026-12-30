package diagreport

import (
	"encoding/json"
	"strings"
	"testing"
)

// The vectors are the ones of mobile-gateway/protocol/test/log-report.test.ts:
// both parsers must accept and reject the same requests.

func sha(fill string) string { return strings.Repeat(fill, 64)[:64] }

func goodManifest() map[string]any {
	return map[string]any{
		"schema":          Schema,
		"idempotency_key": "idem-0000-1111",
		"created_at":      "2026-11-14T09:00:00.000Z",
		"reason":          "sync-lag",
		"sections": []any{
			map[string]any{"name": "app.log", "encoding": "utf8", "bytes": 1024, "sha256": sha("a"), "chunks": 1, "lines": 8},
			map[string]any{"name": "state.json", "encoding": "utf8", "bytes": 12, "sha256": sha("b"), "chunks": 1},
		},
		"app":        map[string]any{"version": "0.6.5+60", "protocol": "1.15", "platform": "android", "debug": false, "platform_version": "Android 15"},
		"state":      map[string]any{"link": "lan", "last_frame_age_ms": 7300},
		"redactions": []any{"deny-keys"},
		"truncated":  false,
	}
}

func body(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func wantCode(t *testing.T, v any, code string) {
	t.Helper()
	_, e := ParseArgs(body(t, v))
	if e == nil {
		t.Fatalf("accepted %v", v)
	}
	if e.Code != code {
		t.Fatalf("got %s, want %s", e.Code, code)
	}
}

func TestBeginKeepsAppExtrasAndState(t *testing.T) {
	parsed, e := ParseArgs(body(t, map[string]any{"phase": "begin", "manifest": goodManifest()}))
	if e != nil {
		t.Fatal(e)
	}
	m := parsed.Manifest
	if parsed.Phase != "begin" || len(m.Sections) != 2 || m.Sections[0].Name != "app.log" || m.Sections[1].Name != "state.json" {
		t.Fatalf("sections: %+v", m.Sections)
	}
	if m.Reason != "sync-lag" || m.App["platform_version"] != "Android 15" || m.State["last_frame_age_ms"] != float64(7300) {
		t.Fatalf("manifest: %+v", m)
	}
	if len(m.Redactions) != 1 || m.Redactions[0] != "deny-keys" || m.Truncated == nil || *m.Truncated {
		t.Fatalf("redactions/truncated: %+v %v", m.Redactions, m.Truncated)
	}
	// Fields that were not given stay absent.
	minimal := goodManifest()
	delete(minimal, "state")
	delete(minimal, "redactions")
	delete(minimal, "truncated")
	again, e := ParseArgs(body(t, map[string]any{"phase": "begin", "manifest": minimal}))
	if e != nil {
		t.Fatal(e)
	}
	encoded, err := json.Marshal(again.Manifest)
	if err != nil {
		t.Fatal(err)
	}
	out := string(encoded)
	for _, key := range []string{"\"state\"", "\"redactions\"", "\"truncated\""} {
		if strings.Contains(out, key) {
			t.Fatalf("%s leaked into a minimal manifest: %s", key, out)
		}
	}
}

func TestBeginRejectsBadShapes(t *testing.T) {
	bad := func(patch map[string]any) map[string]any {
		m := goodManifest()
		for k, v := range patch {
			m[k] = v
		}
		return map[string]any{"phase": "begin", "manifest": m}
	}
	for _, patch := range []map[string]any{
		{"schema": 2},
		{"idempotency_key": "短"},
		{"idempotency_key": "has space here"},
		{"created_at": "不是时间"},
		{"reason": "whatever"},
		{"sections": []any{}},
		{"sections": "app.log"},
		{"app": map[string]any{"version": "1", "protocol": "1", "platform": "android"}},
		{"host_window_minutes": 121},
		{"redactions": []any{""}},
	} {
		wantCode(t, bad(patch), CodeInvalidRequest)
	}
	wantCode(t, map[string]any{"phase": "begin", "manifest": nil}, CodeInvalidRequest)
	// The error names the field: that is the only clue in the log.
	_, e := ParseArgs(body(t, bad(map[string]any{"idempotency_key": "短"})))
	if e.Field != "idempotency_key" {
		t.Fatalf("field %q", e.Field)
	}
}

func TestSectionNameIsTheFirstPathDefence(t *testing.T) {
	section := func(name string) map[string]any {
		return map[string]any{"name": name, "encoding": "utf8", "bytes": 1, "sha256": sha("a"), "chunks": 1}
	}
	for _, name := range []string{"../escape", "App.log", ".hidden", "a/b", "", strings.Repeat("x", 65), "..", "a\\b"} {
		m := goodManifest()
		m["sections"] = []any{section(name)}
		wantCode(t, map[string]any{"phase": "begin", "manifest": m}, CodeInvalidRequest)
	}
}

func TestBeginBudgets(t *testing.T) {
	section := func(name string, patch map[string]any) map[string]any {
		s := map[string]any{"name": name, "encoding": "utf8", "bytes": 1, "sha256": sha("b"), "chunks": 1}
		for k, v := range patch {
			s[k] = v
		}
		return s
	}
	with := func(sections ...any) map[string]any {
		m := goodManifest()
		m["sections"] = sections
		return map[string]any{"phase": "begin", "manifest": m}
	}

	// A name twice is a shape error.
	wantCode(t, with(section("a", nil), section("a", nil)), CodeInvalidRequest)
	// Nine sections, a section over MaxBytes, 129 chunks: over budget.
	many := make([]any, 9)
	for i := range many {
		many[i] = section("s"+string(rune('0'+i)), nil)
	}
	wantCode(t, with(many...), CodeTooLarge)
	wantCode(t, with(section("a", map[string]any{"bytes": MaxBytes + 1})), CodeTooLarge)
	wantCode(t, with(section("a", map[string]any{"chunks": 129})), CodeTooLarge)
	// A negative size, zero chunks, a bad hash, an unknown encoding: shape.
	for _, patch := range []map[string]any{{"bytes": -1}, {"chunks": 0}, {"sha256": "not-a-hash"}, {"encoding": "hex"}, {"lines": -1}} {
		wantCode(t, with(section("a", patch)), CodeInvalidRequest)
	}
	// Two legal sections whose sum is over budget are refused by the total.
	half := int64(MaxBytes/2) + 1024
	wantCode(t, with(section("a", map[string]any{"bytes": half}), section("b", map[string]any{"bytes": half})), CodeTooLarge)
	// At the total limit exactly, with the chunk count at its limit too.
	want, e := ParseArgs(body(t, with(
		section("a", map[string]any{"bytes": MaxBytes, "chunks": MaxChunks}),
	)))
	if e != nil || want.Manifest.DeclaredBytes() != MaxBytes {
		t.Fatalf("at the limit: %v", e)
	}
}

func TestChunkShape(t *testing.T) {
	base := map[string]any{"phase": "chunk", "report_id": "report-1", "section": "app.log", "index": 0, "sha256": sha("c")}
	parsed, e := ParseArgs(body(t, func() map[string]any {
		b := map[string]any{}
		for k, v := range base {
			b[k] = v
		}
		b["text"] = "{\"code\":\"sync.link\"}\n"
		return b
	}()))
	if e != nil {
		t.Fatal(e)
	}
	if parsed.Phase != "chunk" || parsed.Text != "{\"code\":\"sync.link\"}\n" || parsed.Base64 != "" {
		t.Fatalf("%+v", parsed)
	}
	b64, e := ParseArgs(body(t, map[string]any{"phase": "chunk", "report_id": "report-1", "section": "state", "index": 0, "sha256": sha("d"), "base64": "AAEC"}))
	if e != nil || b64.Base64 != "AAEC" || b64.Text != "" {
		t.Fatalf("%+v %v", b64, e)
	}
	for _, patch := range []map[string]any{
		{"text": nil, "base64": nil},
		{"text": "x", "base64": "eA=="},
		{"text": 1},
		{"text": "x", "index": -1},
		{"text": "x", "index": 128},
		{"text": "x", "sha256": "not-a-hash"},
		{"text": "x", "section": "App.LOG"},
		{"text": "x", "report_id": "has space"},
		{"text": "x", "report_id": ""},
	} {
		req := map[string]any{}
		for k, v := range base {
			req[k] = v
		}
		for k, v := range patch {
			req[k] = v
		}
		wantCode(t, req, CodeInvalidRequest)
	}
}

func TestChunkSizeBudget(t *testing.T) {
	base := func(text string) map[string]any {
		return map[string]any{"phase": "chunk", "report_id": "report-1", "section": "app.log", "index": 0, "sha256": sha("d"), "text": text}
	}
	wantCode(t, base(strings.Repeat("x", MaxChunkBytes+1)), CodeTooLarge)
	if _, e := ParseArgs(body(t, base(strings.Repeat("x", MaxChunkBytes)))); e != nil {
		t.Fatal(e)
	}
	// base64 is judged by its decoded size.
	encoded := strings.Repeat("A", (MaxChunkBytes/3+1)*4+8)
	wantCode(t, map[string]any{"phase": "chunk", "report_id": "report-1", "section": "app.log", "index": 0, "sha256": sha("d"), "base64": encoded}, CodeTooLarge)
	// The whole frame has a budget of its own.
	padded := base("x")
	padded["pad"] = strings.Repeat("y", MaxControlBytes)
	wantCode(t, padded, CodeTooLarge)
}

func TestCommitAbortAndUnknownPhases(t *testing.T) {
	for _, phase := range []string{"commit", "abort"} {
		parsed, e := ParseArgs(body(t, map[string]any{"phase": phase, "report_id": "report-1"}))
		if e != nil || parsed.Phase != phase || parsed.ReportID != "report-1" || parsed.Manifest != nil {
			t.Fatalf("%s: %+v %v", phase, parsed, e)
		}
	}
	wantCode(t, map[string]any{"phase": "commit"}, CodeInvalidRequest)
	wantCode(t, map[string]any{"phase": "abort", "report_id": ""}, CodeInvalidRequest)
	wantCode(t, map[string]any{"phase": "delete", "report_id": "report-1"}, CodeInvalidRequest)
	wantCode(t, map[string]any{"report_id": "report-1"}, CodeInvalidRequest)
	wantCode(t, nil, CodeInvalidRequest)
	wantCode(t, []any{"begin"}, CodeInvalidRequest)
	if _, e := ParseArgs([]byte("{not json")); e == nil || e.Code != CodeInvalidRequest {
		t.Fatalf("bad json: %v", e)
	}
}

func TestStatusOf(t *testing.T) {
	want := map[string]int{
		CodeInvalidRequest: 400, CodeForbidden: 403, CodeNotFound: 404, CodeConflict: 409,
		CodeIncomplete: 409, CodeTooLarge: 413, CodeRateLimited: 429, CodeUnavailable: 503, "other": 500,
	}
	for code, status := range want {
		if got := StatusOf(code); got != status {
			t.Fatalf("%s: %d, want %d", code, got, status)
		}
	}
}
