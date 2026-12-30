package diagreport

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/router"
)

// The routes are driven the way the server drives them (routetest.Do, with
// the headers and the origin a test chooses), because who is asking is half
// of what these routes decide.

const testPhone = "X-Test-Phone"

// testPairing stands where the server passes mobilerelay.PairingOf: the
// pairing comes from the tunnel's mark, well-formed or nothing.
const testPairing = "X-Test-Pairing"

var testPairingRe = regexp.MustCompile(`^[a-f0-9]{32}$`)

var (
	pairingA = strings.Repeat("a", 32)
	pairingB = strings.Repeat("b", 32)
)

func newReg(t *testing.T, dataDir, relayLog string) *router.Registry {
	t.Helper()
	reg := router.New("")
	Register(reg, Config{DataDir: dataDir, RelayLog: relayLog,
		FromPhone: func(r *http.Request) bool { return r.Header.Get(testPhone) == "1" },
		Owner: func(r *http.Request) string {
			v := r.Header.Get(testPairing)
			if testPairingRe.MatchString(v) {
				return v
			}
			return ""
		}})
	return reg
}

func call(t *testing.T, reg *router.Registry, method, target, body string, header map[string]string, remote string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range header {
		req.Header.Set(k, v)
	}
	if remote != "" {
		req.RemoteAddr = remote
	}
	rt := reg.Lookup(req)
	if rt == nil {
		t.Fatalf("no route for %s %s", method, target)
	}
	b, over, err := httpx.ReadBody(req, httpx.BodyLimit)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	if err := rt.Handler(w, req, b, over); err != nil {
		t.Fatalf("%s %s: %v", method, target, err)
	}
	return w
}

func jsonOf(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatalf("not JSON: %s", w.Body)
	}
	return v
}

func asJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func phone(pairing string) map[string]string {
	return map[string]string{testPhone: "1", testPairing: pairing}
}

func errorCode(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	e, _ := jsonOf(t, w)["error"].(map[string]any)
	code, _ := e["code"].(string)
	return code
}

// reportID begins a one-section report for a phone.
func reportID(t *testing.T, reg *router.Registry, pairing, key string, extra map[string]any) string {
	t.Helper()
	w := call(t, reg, http.MethodPost, reportPath, asJSON(t, beginBody(key, appText, extra)), phone(pairing), "")
	if w.Code != http.StatusOK {
		t.Fatalf("begin: %d %s", w.Code, w.Body)
	}
	id, _ := jsonOf(t, w)["report_id"].(string)
	if id == "" {
		t.Fatalf("no id: %s", w.Body)
	}
	return id
}

func TestReportRouteAnswersOnlyTheTunnel(t *testing.T) {
	reg := newReg(t, t.TempDir(), "")
	body := asJSON(t, beginBody("idem-0000-1111", appText, nil))
	// A program on this computer, a reverse proxy's client: the same 403.
	for _, remote := range []string{"", "127.0.0.1:5000"} {
		w := call(t, reg, http.MethodPost, reportPath, body, nil, remote)
		if w.Code != http.StatusForbidden || errorCode(t, w) != CodeForbidden {
			t.Fatalf("without the tunnel: %d %s", w.Code, w.Body)
		}
	}
	w := call(t, reg, http.MethodPost, reportPath, body, phone(pairingA), "")
	if w.Code != http.StatusOK {
		t.Fatalf("through the tunnel: %d %s", w.Code, w.Body)
	}
	if got := jsonOf(t, w); got["max_chunk_bytes"] != float64(MaxChunkBytes) || got["received"] == nil {
		t.Fatalf("receipt: %v", got)
	}
}

func TestReportRoundTripWithTheDesktopHalf(t *testing.T) {
	dataDir := t.TempDir()
	now := time.Now().UTC()
	relayLog := filepath.Join(dataDir, "logs", "mobile-relay.log")
	writeLines(t, relayLog,
		now.Format(tsLayout)+" relay: phone tunnel ab12 opened; 1 open",
		now.Format(tsLayout)+" WARN request ab12 GET /api/health failed: EOF")
	reg := newReg(t, dataDir, relayLog)

	id := reportID(t, reg, pairingA, "idem-0000-1111", map[string]any{"host_window_minutes": 10})
	chunk := asJSON(t, map[string]any{"phase": "chunk", "report_id": id, "section": "app.log", "index": 0, "sha256": shaHex(appText), "text": appText})
	if w := call(t, reg, http.MethodPost, reportPath, chunk, phone(pairingA), ""); w.Code != http.StatusOK {
		t.Fatalf("chunk: %d %s", w.Code, w.Body)
	}
	w := call(t, reg, http.MethodPost, reportPath, asJSON(t, map[string]any{"phase": "commit", "report_id": id}), phone(pairingA), "")
	if w.Code != http.StatusOK {
		t.Fatalf("commit: %d %s", w.Code, w.Body)
	}
	stored := jsonOf(t, w)
	dir, _ := stored["written_to"].(string)
	if !strings.HasPrefix(dir, filepath.Join(dataDir, reportDirName)) {
		t.Fatalf("written_to %q is not under the data dir", dir)
	}
	for _, name := range []string{"manifest.json", "app.log.jsonl", "host.log.jsonl", "host.sysinfo.jsonl", "summary.txt"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	host, _ := os.ReadFile(filepath.Join(dir, "host.log.jsonl"))
	if !strings.Contains(string(host), "phone tunnel ab12 opened") || !strings.Contains(string(host), `"level":"warn"`) {
		t.Fatalf("host.log.jsonl: %s", host)
	}

	// A program on this computer can see the report landed; a phone cannot.
	w = call(t, reg, http.MethodGet, listPath, "", nil, "127.0.0.1:5000")
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	items, _ := jsonOf(t, w)["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("items: %v", items)
	}
	first := items[0].(map[string]any)
	if first["report_id"] != id || first["owner"] != pairingA || strings.Contains(w.Body.String(), "sync.link") {
		t.Fatalf("item: %v", first)
	}
	w = call(t, reg, http.MethodGet, listPath, "", phone(pairingA), "127.0.0.1:5000")
	if w.Code != http.StatusNotFound {
		t.Fatalf("a phone listed the reports: %d", w.Code)
	}
	w = call(t, reg, http.MethodGet, listPath, "", nil, "")
	if w.Code != http.StatusNotFound {
		t.Fatalf("a remote client listed the reports: %d", w.Code)
	}
}

func TestReportStatusCodes(t *testing.T) {
	reg := newReg(t, t.TempDir(), "")
	id := reportID(t, reg, pairingA, "idem-0000-1111", nil)
	chunk := func(patch map[string]any) string {
		m := map[string]any{"phase": "chunk", "report_id": id, "section": "app.log", "index": 0, "sha256": shaHex(appText), "text": appText}
		for k, v := range patch {
			m[k] = v
		}
		return asJSON(t, m)
	}
	cases := []struct {
		name   string
		body   string
		status int
		code   string
	}{
		{"not JSON", "{nope", 400, CodeInvalidRequest},
		{"no phase", asJSON(t, map[string]any{"report_id": id}), 400, CodeInvalidRequest},
		{"unknown phase", asJSON(t, map[string]any{"phase": "delete", "report_id": id}), 400, CodeInvalidRequest},
		{"empty manifest", asJSON(t, map[string]any{"phase": "begin", "manifest": map[string]any{}}), 400, CodeInvalidRequest},
		{"unknown report", asJSON(t, map[string]any{"phase": "commit", "report_id": "no-such-report"}), 404, CodeNotFound},
		{"missing chunk", asJSON(t, map[string]any{"phase": "commit", "report_id": id}), 409, CodeIncomplete},
		{"other content", chunk(map[string]any{"sha256": shaHex("别的")}), 409, CodeConflict},
		{"over a chunk", chunk(map[string]any{"text": strings.Repeat("x", MaxChunkBytes+1), "sha256": shaHex(strings.Repeat("x", MaxChunkBytes+1))}), 413, CodeTooLarge},
		{"bad section", chunk(map[string]any{"section": "../x"}), 400, CodeInvalidRequest},
		{"abort what is not there", asJSON(t, map[string]any{"phase": "abort", "report_id": "no-such-report"}), 200, ""},
	}
	for _, c := range cases {
		w := call(t, reg, http.MethodPost, reportPath, c.body, phone(pairingA), "")
		if w.Code != c.status {
			t.Fatalf("%s: %d %s, want %d", c.name, w.Code, w.Body, c.status)
		}
		if c.code != "" && errorCode(t, w) != c.code {
			t.Fatalf("%s: code %q, want %q", c.name, errorCode(t, w), c.code)
		}
	}
}

func TestTheOwnerIsThePairingBehindTheRequest(t *testing.T) {
	reg := newReg(t, t.TempDir(), "")
	id := reportID(t, reg, pairingA, "idem-0000-1111", nil)
	// Another pairing cannot touch it, even knowing the id.
	w := call(t, reg, http.MethodPost, reportPath, asJSON(t, map[string]any{"phase": "abort", "report_id": id}), phone(pairingB), "")
	if w.Code != http.StatusForbidden || errorCode(t, w) != CodeForbidden {
		t.Fatalf("foreign abort: %d %s", w.Code, w.Body)
	}
	// The same key under another pairing is another report.
	other := reportID(t, reg, pairingB, "idem-0000-1111", nil)
	if other == id {
		t.Fatal("two pairings share a report")
	}
	// A tunnel that marked no pairing files under the fallback owner.
	w = call(t, reg, http.MethodPost, reportPath, asJSON(t, map[string]any{"phase": "begin", "manifest": beginBody("idem-0000-1111", appText, nil)["manifest"]}),
		map[string]string{testPhone: "1", testPairing: "not-a-fingerprint"}, "")
	if w.Code != http.StatusOK {
		t.Fatalf("fallback owner: %d %s", w.Code, w.Body)
	}
	w = call(t, reg, http.MethodGet, listPath, "", nil, "127.0.0.1:5000")
	if items := jsonOf(t, w)["items"].([]any); len(items) != 0 {
		t.Fatalf("nothing committed yet: %v", items)
	}
}

func TestOwnerHookOverridesTheHeader(t *testing.T) {
	reg := router.New("")
	Register(reg, Config{DataDir: t.TempDir(),
		FromPhone: func(r *http.Request) bool { return r.Header.Get(testPhone) == "1" },
		Owner:     func(r *http.Request) string { return "device-" + r.Header.Get("X-Device") },
	})
	// The pairing header is ignored: the hook names the owner, here device-one.
	w := call(t, reg, http.MethodPost, reportPath, asJSON(t, beginBody("idem-0000-1111", appText, nil)),
		map[string]string{testPhone: "1", testPairing: pairingA, "X-Device": "one"}, "")
	if w.Code != http.StatusOK {
		t.Fatalf("begin: %d %s", w.Code, w.Body)
	}
	id, _ := jsonOf(t, w)["report_id"].(string)
	w = call(t, reg, http.MethodPost, reportPath, asJSON(t, map[string]any{"phase": "commit", "report_id": id}),
		map[string]string{testPhone: "1", testPairing: pairingA, "X-Device": "two"}, "")
	if w.Code != http.StatusForbidden {
		t.Fatalf("another device: %d %s", w.Code, w.Body)
	}
	w = call(t, reg, http.MethodPost, reportPath, asJSON(t, map[string]any{"phase": "abort", "report_id": id}),
		map[string]string{testPhone: "1", "X-Device": "one"}, "")
	if w.Code != http.StatusOK {
		t.Fatalf("the owner: %d %s", w.Code, w.Body)
	}
}

func TestHostLogRoute(t *testing.T) {
	dataDir := t.TempDir()
	relayLog := filepath.Join(dataDir, "logs", "mobile-relay.log")
	now := time.Now().UTC()
	writeLines(t, relayLog,
		now.Format(tsLayout)+" relay: one",
		now.Format(tsLayout)+" WARN relay: two",
		now.Format(tsLayout)+" relay: three")
	reg := newReg(t, dataDir, relayLog)

	w := call(t, reg, http.MethodGet, hostLogPath, "", nil, "")
	if w.Code != http.StatusForbidden {
		t.Fatalf("without the tunnel: %d", w.Code)
	}
	w = call(t, reg, http.MethodGet, hostLogPath, "", phone(pairingA), "")
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("host log: %d %v", w.Code, w.Header())
	}
	got := jsonOf(t, w)
	list, _ := got["entries"].([]any)
	if len(list) != 3 {
		t.Fatalf("entries: %v", got)
	}
	build, _ := got["host_build"].(map[string]any)
	if build["product"] != "alma-server" {
		t.Fatalf("host_build: %v", build)
	}
	next, _ := got["next_seq"].(float64)
	if next == 0 {
		t.Fatal("next_seq should move")
	}
	// The next poll continues where this one ended; max caps the batch.
	w = call(t, reg, http.MethodGet, hostLogPath+"?after_seq="+strconv.FormatInt(int64(next), 10), "", phone(pairingA), "")
	if list, _ = jsonOf(t, w)["entries"].([]any); len(list) != 0 {
		t.Fatalf("nothing new: %v", list)
	}
	w = call(t, reg, http.MethodGet, hostLogPath+"?max=2&after_seq=-5", "", phone(pairingA), "")
	if list, _ = jsonOf(t, w)["entries"].([]any); len(list) != 2 {
		t.Fatalf("max: %v", list)
	}
	// Without a relay log the route still answers, with nothing to say.
	bare := newReg(t, t.TempDir(), "")
	w = call(t, bare, http.MethodGet, hostLogPath, "", phone(pairingA), "")
	if w.Code != http.StatusOK || len(jsonOf(t, w)["entries"].([]any)) != 0 {
		t.Fatalf("no relay log: %d %s", w.Code, w.Body)
	}
}

func TestReportDirFollowsTheEnvironment(t *testing.T) {
	t.Setenv(EnvReportDir, "")
	if ReportDir("") != "" {
		t.Fatal("no data dir, no env: nowhere")
	}
	data := filepath.Join("x", "data")
	if got := ReportDir(data); got != filepath.Join(data, reportDirName) {
		t.Fatalf("default: %q", got)
	}
	t.Setenv(EnvReportDir, filepath.Join(t.TempDir(), "elsewhere"))
	if got := ReportDir(data); got != os.Getenv(EnvReportDir) {
		t.Fatalf("from the environment: %q", got)
	}
}
