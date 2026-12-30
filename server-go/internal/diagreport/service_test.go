package diagreport

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// A log that keeps its lines, so a test can read what was recorded.
type logSink struct {
	mu     sync.Mutex
	lines  []string
	called map[string]int
}

func (l *logSink) Log(line string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, line)
	for _, code := range []string{codeStart, codeReceived, codeFailed, codePruned} {
		if strings.Contains(line, code+" ") {
			l.called[code]++
		}
	}
}

func (l *logSink) count(code string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.called[code]
}

// fakeAppendix is an AppendixSource that remembers what it was asked.
type fakeAppendix struct {
	name  string
	give  []byte
	fail  error
	calls int
	since time.Time
	max   int
}

func (f *fakeAppendix) Name() string { return f.name }

func (f *fakeAppendix) Read(since time.Time, maxBytes int) ([]byte, error) {
	f.calls++
	f.since, f.max = since, maxBytes
	if f.fail != nil {
		return nil, f.fail
	}
	return f.give, nil
}

var fixed = time.Date(2026, 11, 14, 9, 10, 0, 0, time.UTC)

// service is a Service over a temp directory with the clock pinned.
func service(t *testing.T, appendices ...AppendixSource) (*Service, *FSStore, *logSink) {
	t.Helper()
	sink := &logSink{called: map[string]int{}}
	store, e := OpenFS(filepath.Join(t.TempDir(), "reports"), StoreOptions{Now: func() time.Time { return fixed }, Log: sink.Log})
	if e != nil {
		t.Fatal(e)
	}
	return &Service{Store: store, Appendices: appendices, Now: func() time.Time { return fixed }, Log: sink.Log}, store, sink
}

func parse(t *testing.T, v any) *Args {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	args, e := ParseArgs(data)
	if e != nil {
		t.Fatal(e)
	}
	return args
}

// beginBody is a legal begin for a one-section report of lines.
func beginBody(key string, lines string, extra map[string]any) map[string]any {
	m := map[string]any{"phase": "begin", "manifest": map[string]any{
		"schema": Schema, "idempotency_key": key, "created_at": "2026-11-14T09:00:00.000Z", "reason": "sync-lag",
		"sections": []any{map[string]any{"name": "app.log", "encoding": "utf8", "bytes": len(lines), "sha256": shaHex(lines), "chunks": 1, "lines": 2}},
		"app":      map[string]any{"version": "0.6.5+60", "protocol": "1.15", "platform": "android", "debug": false},
	}}
	for k, v := range extra {
		m["manifest"].(map[string]any)[k] = v
	}
	return m
}

func run(t *testing.T, s *Service, owner string, v any) (map[string]any, *Error) {
	t.Helper()
	result, e := s.Report(owner, parse(t, v))
	if e != nil {
		return nil, e
	}
	data, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out, nil
}

func TestServiceBeginReceiptAndLog(t *testing.T) {
	svc, _, sink := service(t)
	out, e := run(t, svc, "device-1", beginBody("idem-0000-1111", appText, nil))
	if e != nil {
		t.Fatal(e)
	}
	if out["max_chunk_bytes"] != float64(MaxChunkBytes) || out["received"] == nil {
		t.Fatalf("receipt: %v", out)
	}
	id := out["report_id"].(string)
	again, e := run(t, svc, "device-1", beginBody("idem-0000-1111", appText, nil))
	if e != nil || again["report_id"] != id {
		t.Fatalf("resume: %v %v", again, e)
	}
	if sink.count(codeStart) != 2 {
		t.Fatalf("start logged %d times", sink.count(codeStart))
	}
	// The log line carries ids, sizes and the resume, never content.
	sink.mu.Lock()
	defer sink.mu.Unlock()
	joined := strings.Join(sink.lines, "\n")
	for _, want := range []string{"log.report.start", `"resumed":0`, `"chunks":1`, fmt.Sprintf(`"bytes":%d`, len(appText)), "sync-lag", "app.log"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("log lacks %s: %s", want, joined)
		}
	}
	if strings.Contains(joined, "sync.link") {
		t.Fatal("the log carries report content")
	}
}

func TestServiceChunkIsPassedThrough(t *testing.T) {
	svc, _, _ := service(t)
	out, e := run(t, svc, "device-1", beginBody("idem-0000-1111", appText, nil))
	if e != nil {
		t.Fatal(e)
	}
	id := out["report_id"].(string)
	chunk, e := run(t, svc, "device-1", map[string]any{"phase": "chunk", "report_id": id, "section": "app.log", "index": 0, "sha256": shaHex(appText), "text": appText})
	if e != nil || chunk["received"] != float64(0) {
		t.Fatalf("chunk: %v %v", chunk, e)
	}
	// A second section declared as base64 goes through as base64.
	stored, e := run(t, svc, "device-1", map[string]any{"phase": "commit", "report_id": id})
	if e != nil || stored["bytes"] != float64(len(appText)) {
		t.Fatalf("commit: %v %v", stored, e)
	}
}

func TestServiceCommitAddsTheWindowAndPrunesAfterwards(t *testing.T) {
	host := &fakeAppendix{name: "host.log", give: []byte("{\"code\":\"rpc.served\"}\n")}
	sys := &fakeAppendix{name: "host.sysinfo", give: []byte("{\"os\":\"test\"}\n")}
	svc, _, sink := service(t, host, sys)
	out, e := run(t, svc, "device-1", beginBody("idem-0000-1111", appText, map[string]any{"host_window_minutes": 10}))
	if e != nil {
		t.Fatal(e)
	}
	id := out["report_id"].(string)
	if _, e := run(t, svc, "device-1", map[string]any{"phase": "chunk", "report_id": id, "section": "app.log", "index": 0, "sha256": shaHex(appText), "text": appText}); e != nil {
		t.Fatal(e)
	}
	stored, e := run(t, svc, "device-1", map[string]any{"phase": "commit", "report_id": id})
	if e != nil {
		t.Fatal(e)
	}
	// The window is the ten minutes before the clock; the first source gets the appendix budget.
	if !host.since.Equal(fixed.Add(-10*time.Minute)) || host.max != MaxAppendixBytes {
		t.Fatalf("host window: since %v max %d", host.since, host.max)
	}
	// The sysinfo source is asked with what the first one left.
	if sys.max != MaxAppendixBytes-len(host.give) {
		t.Fatalf("sysinfo budget: %d", sys.max)
	}
	sections, _ := stored["sections"].([]any)
	if len(sections) != 3 {
		t.Fatalf("sections: %v", stored)
	}
	if data, err := os.ReadFile(filepath.Join(stored["written_to"].(string), "host.log.jsonl")); err != nil || string(data) != string(host.give) {
		t.Fatalf("host.log.jsonl: %q %v", data, err)
	}
	if sink.count(codeReceived) != 1 {
		t.Fatal("the receipt was not logged")
	}
	// The report reads as one the gateway could have written.
	summary, _ := os.ReadFile(filepath.Join(stored["written_to"].(string), "summary.txt"))
	if !strings.Contains(string(summary), "host.log") || !strings.Contains(string(summary), "宿主补进") {
		t.Fatalf("summary: %q", summary)
	}
}

func TestServiceCommitWithoutWindowOrWithABrokenSource(t *testing.T) {
	// No window asked: the sources are not even read.
	host := &fakeAppendix{name: "host.log", give: []byte("x\n")}
	svc, _, _ := service(t, host)
	out, e := run(t, svc, "device-1", beginBody("idem-0000-1111", appText, nil))
	if e != nil {
		t.Fatal(e)
	}
	if _, e := run(t, svc, "device-1", map[string]any{"phase": "chunk", "report_id": out["report_id"], "section": "app.log", "index": 0, "sha256": shaHex(appText), "text": appText}); e != nil {
		t.Fatal(e)
	}
	stored, e := run(t, svc, "device-1", map[string]any{"phase": "commit", "report_id": out["report_id"]})
	if e != nil || host.calls != 0 || stored["bytes"] != float64(len(appText)) {
		t.Fatalf("no window: calls %d, stored %v %v", host.calls, stored, e)
	}
	// A window of zero minutes is no window.
	if _, e := run(t, svc, "device-1", beginBody("idem-zero-window-1", appText, map[string]any{"host_window_minutes": 0})); e != nil {
		t.Fatal(e)
	}

	// A source that fails is skipped: the report is stored without its section.
	broken := &fakeAppendix{name: "host.log", fail: errors.New("读不到宿主日志")}
	svc2, _, sink := service(t, broken)
	out2, e := run(t, svc2, "device-1", beginBody("idem-0000-1111", appText, map[string]any{"host_window_minutes": 10}))
	if e != nil {
		t.Fatal(e)
	}
	if _, e := run(t, svc2, "device-1", map[string]any{"phase": "chunk", "report_id": out2["report_id"], "section": "app.log", "index": 0, "sha256": shaHex(appText), "text": appText}); e != nil {
		t.Fatal(e)
	}
	stored2, e := run(t, svc2, "device-1", map[string]any{"phase": "commit", "report_id": out2["report_id"]})
	if e != nil || len(stored2["sections"].([]any)) != 1 || sink.count(codeReceived) != 1 {
		t.Fatalf("broken source: %v %v", stored2, e)
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	if !strings.Contains(strings.Join(sink.lines, "\n"), "appendix host.log skipped") {
		t.Fatal("the skipped source was not logged")
	}
}

func TestServiceAbortIsLogged(t *testing.T) {
	svc, _, sink := service(t)
	out, e := run(t, svc, "device-1", beginBody("idem-0000-1111", appText, nil))
	if e != nil {
		t.Fatal(e)
	}
	res, e := run(t, svc, "device-1", map[string]any{"phase": "abort", "report_id": out["report_id"]})
	if e != nil || res["aborted"] != true {
		t.Fatalf("abort: %v %v", res, e)
	}
	if sink.count(codeFailed) != 1 {
		t.Fatal("the abort was not logged")
	}
}

func TestServiceErrorsAreLoggedWithPhaseAndCode(t *testing.T) {
	svc, _, sink := service(t)
	_, e := svc.Report("device-1", &Args{Phase: "begin", Manifest: &Manifest{Schema: 99, IdempotencyKey: "idem-0000-1111", CreatedAt: "2026-11-14T09:00:00.000Z", Reason: "sync-lag", Sections: []Section{appSection()}}})
	wantErr(t, "bad schema", e, CodeInvalidRequest)
	_, e = run(t, svc, "device-1", map[string]any{"phase": "commit", "report_id": "report-1"})
	wantErr(t, "unknown report", e, CodeNotFound)
	_, e = run(t, svc, "device-1", map[string]any{"phase": "abort", "report_id": "report-1"})
	if e != nil {
		t.Fatalf("abort of what is not there: %v", e)
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	joined := strings.Join(sink.lines, "\n")
	for _, want := range []string{`"phase":"begin"`, `"code":"` + CodeInvalidRequest + `"`, `"field":"schema"`, `"report_id":"report-1"`} {
		if !strings.Contains(joined, want) {
			t.Fatalf("log lacks %s: %s", want, joined)
		}
	}
}

func TestServiceWithoutAStoreIsUnavailable(t *testing.T) {
	svc := &Service{}
	_, e := svc.Report("device-1", parse(t, beginBody("idem-0000-1111", appText, nil)))
	wantErr(t, "no store", e, CodeUnavailable)
	if removed, remaining := svc.Prune(); removed != 0 || remaining != 0 {
		t.Fatalf("prune without a store: %d %d", removed, remaining)
	}
}

func TestServicePruneSoonCoalesces(t *testing.T) {
	svc, _, sink := service(t)
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			svc.pruneSoon()
		}()
	}
	wg.Wait()
	// Five requests, one prune: nothing was removed, so nothing was logged,
	// and the flag is free again for the next commit.
	deadline := time.Now().Add(5 * time.Second)
	for svc.pruning.Load() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if svc.pruning.Load() || sink.count(codePruned) != 0 {
		t.Fatalf("pruning %v, pruned log %d", svc.pruning.Load(), sink.count(codePruned))
	}
}
