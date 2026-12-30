package diagreport

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// The scenarios are those of mobile-gateway/test/log-report-store.test.ts
// that pin the store's invariants, plus the two rules this store adds
// (stale in-flight reports yield their slot; nothing follows a symlink).

const appText = "{\"code\":\"sync.link\"}\n{\"code\":\"sync.stall\"}\n"

func shaHex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func shaBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func appSection() Section {
	return Section{Name: "app.log", Encoding: "utf8", Bytes: int64(len(appText)), SHA256: shaHex(appText), Chunks: 1}
}

// manifest is a legal report: one UTF-8 section holding APP_TEXT, unless
// the test says otherwise.
func manifest(key string, sections ...Section) *Manifest {
	if len(sections) == 0 {
		sections = []Section{appSection()}
	}
	return &Manifest{Schema: Schema, IdempotencyKey: key, CreatedAt: "2026-11-14T09:00:00.000Z",
		Reason: "sync-lag", Sections: sections,
		App: map[string]any{"version": "0.6.5+60", "protocol": "1.15", "platform": "android", "debug": false}}
}

// clock is a store time the test moves by hand.
type clock struct{ now time.Time }

func (c *clock) Now() time.Time { return c.now }

func newStore(t *testing.T) (*FSStore, string) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "reports")
	s, e := OpenFS(dir, StoreOptions{})
	if e != nil {
		t.Fatal(e)
	}
	return s, dir
}

func clockStore(t *testing.T, dir string, c *clock) *FSStore {
	t.Helper()
	s, e := OpenFS(dir, StoreOptions{Now: c.Now})
	if e != nil {
		t.Fatal(e)
	}
	return s
}

func mustBegin(t *testing.T, s *FSStore, owner string, m *Manifest) string {
	t.Helper()
	id, received, e := s.Begin(owner, m)
	if e != nil {
		t.Fatalf("begin %s: %v", m.IdempotencyKey, e)
	}
	if len(received) != 0 {
		t.Fatalf("a new report received chunks: %v", received)
	}
	return id
}

func mustPut(t *testing.T, s *FSStore, owner, id, section string, index int64, text string) {
	t.Helper()
	if e := s.PutChunk(owner, id, ChunkInput{Section: section, Index: index, SHA256: shaHex(text), Text: text}); e != nil {
		t.Fatalf("put %s#%d: %v", section, index, e)
	}
}

func mustCommit(t *testing.T, s *FSStore, owner, id string, appendices ...Appendix) *StoredReport {
	t.Helper()
	stored, e := s.Commit(owner, id, appendices)
	if e != nil {
		t.Fatalf("commit %s: %v", id, e)
	}
	return stored
}

func wantErr(t *testing.T, what string, e *Error, code string) {
	t.Helper()
	if e == nil {
		t.Fatalf("%s: accepted", what)
	}
	if e.Code != code {
		t.Fatalf("%s: %v, want %s", what, e, code)
	}
}

func readJSON(t *testing.T, path string, v any) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, v); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

// snapshot lists every file under dir with its bytes, so a refused request
// can be shown to have changed nothing.
func snapshot(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, path)
		if info.IsDir() {
			out[rel+"/"] = ""
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		out[rel] = string(data)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func sameSnapshot(t *testing.T, before, after map[string]string) {
	t.Helper()
	if len(before) != len(after) {
		t.Fatalf("the disk changed:\nbefore %v\nafter  %v", keys(before), keys(after))
	}
	for k, v := range before {
		if after[k] != v {
			t.Fatalf("the disk changed at %s", k)
		}
	}
}

func keys(m map[string]string) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func reportIDs(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		if e.Name() != indexName && e.Name() != indexName+".tmp" {
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

func TestBeginWritesManifestAndIsIdempotent(t *testing.T) {
	s, dir := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-aaaa-bbbb", appSection()))
	again, received, e := s.Begin("device-a", manifest("idem-aaaa-bbbb", appSection()))
	if e != nil || again != id || len(received) != 0 {
		t.Fatalf("again %s %v %v", again, received, e)
	}
	var stored map[string]any
	readJSON(t, filepath.Join(dir, id, "manifest.json"), &stored)
	if stored["report_id"] != id || stored["committed"] != nil || stored["owner_device_id"] != "device-a" {
		t.Fatalf("manifest: %v", stored)
	}
	if stored["app"].(map[string]any)["version"] != "0.6.5+60" {
		t.Fatalf("the phone's app block was not kept: %v", stored["app"])
	}
	var index struct {
		Version int               `json:"version"`
		Keys    map[string]string `json:"keys"`
	}
	readJSON(t, filepath.Join(dir, indexName), &index)
	if index.Keys[indexKey("device-a", "idem-aaaa-bbbb")] != id || index.Version != 1 {
		t.Fatalf("index: %+v", index)
	}
}

func TestCommitAssemblesUTF8AndBase64(t *testing.T) {
	s, _ := newStore(t)
	binary := []byte{0, 1, 2, 250}
	two := manifest("idem-two", appSection(),
		Section{Name: "state", Encoding: "base64", Bytes: int64(len(binary)), SHA256: shaBytes(binary), Chunks: 1})
	id := mustBegin(t, s, "device-a", two)
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	if e := s.PutChunk("device-a", id, ChunkInput{Section: "state", Index: 0, SHA256: shaBytes(binary),
		Base64: base64.StdEncoding.EncodeToString(binary)}); e != nil {
		t.Fatal(e)
	}
	stored := mustCommit(t, s, "device-a", id)
	if stored.Bytes != int64(len(appText)+len(binary)) || len(stored.Sections) != 2 ||
		stored.Sections[0].Name != "app.log" || stored.Sections[1].Name != "state" {
		t.Fatalf("stored: %+v", stored)
	}
	if data, err := os.ReadFile(filepath.Join(stored.WrittenTo, "app.log.jsonl")); err != nil || string(data) != appText {
		t.Fatalf("app.log.jsonl: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(stored.WrittenTo, "state.bin")); err != nil || !bytes.Equal(data, binary) {
		t.Fatalf("state.bin: %v %v", data, err)
	}
	summary, err := os.ReadFile(filepath.Join(stored.WrittenTo, "summary.txt"))
	if err != nil || !strings.Contains(string(summary), "报告 ") || !strings.Contains(string(summary), "app.log") {
		t.Fatalf("summary: %q %v", summary, err)
	}
	if _, err := os.Stat(filepath.Join(stored.WrittenTo, ".tmp")); !os.IsNotExist(err) {
		t.Fatalf("the parts directory is still there: %v", err)
	}
	// Committing again is the same receipt, not a second report.
	twice := mustCommit(t, s, "device-a", id)
	if !reflect.DeepEqual(twice, stored) {
		t.Fatalf("second commit: %+v", twice)
	}
	// A chunk after commit is refused.
	wantErr(t, "chunk after commit", s.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}), CodeConflict)
}

func TestResumeReturnsReceivedChunks(t *testing.T) {
	s, dir := newStore(t)
	text := "line-a\nline-b\n"
	two := manifest("idem-resume", Section{Name: "app.log", Encoding: "utf8", Bytes: int64(len(text)), SHA256: shaHex(text), Chunks: 2})
	id := mustBegin(t, s, "device-a", two)
	mustPut(t, s, "device-a", id, "app.log", 0, "line-a\n")

	resumed, received, e := s.Begin("device-a", two)
	if e != nil || resumed != id || len(received) != 1 || received[0] != (ChunkRef{Section: "app.log", Index: 0}) {
		t.Fatalf("resume %s %v %v", resumed, received, e)
	}
	// The same after a restart: the parts on disk are the truth.
	reopened := clockStore(t, dir, &clock{now: time.Now()})
	resumed, received, e = reopened.Begin("device-a", two)
	if e != nil || resumed != id || len(received) != 1 || received[0].Index != 0 {
		t.Fatalf("resume after restart %s %v %v", resumed, received, e)
	}
	mustPut(t, reopened, "device-a", id, "app.log", 1, "line-b\n")
	stored := mustCommit(t, reopened, "device-a", id)
	if data, _ := os.ReadFile(filepath.Join(stored.WrittenTo, "app.log.jsonl")); string(data) != text {
		t.Fatalf("assembled %q", data)
	}
}

func TestCommitIncompleteLeavesNoFinalFile(t *testing.T) {
	s, dir := newStore(t)
	text := "line-a\nline-b\n"
	two := manifest("idem-incomplete", Section{Name: "app.log", Encoding: "utf8", Bytes: int64(len(text)), SHA256: shaHex(text), Chunks: 2})
	id := mustBegin(t, s, "device-a", two)
	mustPut(t, s, "device-a", id, "app.log", 0, "line-a\n")
	_, e := s.Commit("device-a", id, nil)
	wantErr(t, "commit", e, CodeIncomplete)
	if !strings.Contains(e.Detail, "app.log#1") {
		t.Fatalf("the detail should name the missing chunk: %q", e.Detail)
	}
	// No finished file and no committed flag: never taken for a report.
	if _, err := os.Stat(filepath.Join(dir, id, "app.log.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("a finished file was left behind: %v", err)
	}
	leftovers, _ := filepath.Glob(filepath.Join(dir, id, ".*.tmp"))
	if len(leftovers) != 0 {
		t.Fatalf("staging files were left behind: %v", leftovers)
	}
	var stored map[string]any
	readJSON(t, filepath.Join(dir, id, "manifest.json"), &stored)
	if stored["committed"] == true {
		t.Fatal("marked committed")
	}
	if again, _, e := s.Begin("device-a", two); e != nil || again != id {
		t.Fatalf("a retry must still find the same report: %s %v", again, e)
	}
	if list, e := s.List(); e != nil || len(list) != 0 {
		t.Fatalf("an unfinished report was listed: %v %v", list, e)
	}
}

func TestChunkValidation(t *testing.T) {
	s, _ := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-chunks", appSection()))
	// Content that does not hash to what was declared.
	wantErr(t, "other content", s.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex("别的"), Text: appText}), CodeConflict)
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	// The same chunk again is nothing.
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	// The same index with other content is a conflict.
	wantErr(t, "same index other sha", s.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex("x"), Text: "x"}), CodeConflict)
	wantErr(t, "index out of range", s.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 1, SHA256: shaHex("x"), Text: "x"}), CodeInvalidRequest)
	wantErr(t, "both encodings", s.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex("x"), Text: "x", Base64: "eA=="}), CodeInvalidRequest)
	wantErr(t, "over a chunk", s.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(strings.Repeat("x", MaxChunkBytes+1)), Text: strings.Repeat("x", MaxChunkBytes+1)}), CodeTooLarge)
	// Only one part is on disk for the index.
	parts, _ := filepath.Glob(filepath.Join(s.Dir(), id, ".tmp", "*.part"))
	if len(parts) != 1 {
		t.Fatalf("parts: %v", parts)
	}
}

func TestWholeSectionValidation(t *testing.T) {
	s, _ := newStore(t)
	lied := manifest("idem-lied", Section{Name: "app.log", Encoding: "utf8", Bytes: int64(len(appText)), SHA256: shaHex("不是这个内容"), Chunks: 1})
	id := mustBegin(t, s, "device-a", lied)
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	_, e := s.Commit("device-a", id, nil)
	wantErr(t, "lied sha", e, CodeConflict)

	wrongBytes := manifest("idem-wrong-bytes", Section{Name: "app.log", Encoding: "utf8", Bytes: 5, SHA256: shaHex(appText), Chunks: 1})
	second := mustBegin(t, s, "device-a", wrongBytes)
	wantErr(t, "more than declared", s.PutChunk("device-a", second, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}), CodeConflict)
}

func TestAbortIsIdempotent(t *testing.T) {
	s, dir := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-abort", appSection()))
	if e := s.Abort("device-a", id); e != nil {
		t.Fatal(e)
	}
	if _, err := os.Stat(filepath.Join(dir, id)); !os.IsNotExist(err) {
		t.Fatalf("the directory is still there: %v", err)
	}
	if e := s.Abort("device-a", id); e != nil {
		t.Fatalf("abort twice: %v", e)
	}
	_, e := s.Commit("device-a", id, nil)
	wantErr(t, "commit after abort", e, CodeNotFound)
	wantErr(t, "path in the id", s.PutChunk("device-a", "../escape", ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex("x"), Text: "x"}), CodeInvalidRequest)
	_, e = s.Commit("device-a", "不存在的报告", nil)
	wantErr(t, "non-ascii id", e, CodeInvalidRequest)
	// The aborted key is free again.
	if next := mustBegin(t, s, "device-a", manifest("idem-abort", appSection())); next == id {
		t.Fatal("the key made the same id")
	}
}

func TestSectionNameIsTheStoresOwnDefence(t *testing.T) {
	s, _ := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-names", appSection()))
	for _, section := range []string{"../x", "App.log", "a/b", "", "host.log"} {
		wantErr(t, "section "+section, s.PutChunk("device-a", id, ChunkInput{Section: section, Index: 0, SHA256: shaHex("x"), Text: "x"}), CodeInvalidRequest)
	}
}

func TestNoRootIsUnavailable(t *testing.T) {
	s, e := OpenFS("", StoreOptions{})
	if e != nil {
		t.Fatal(e)
	}
	_, _, e = s.Begin("device-a", manifest("idem-none", appSection()))
	wantErr(t, "begin", e, CodeUnavailable)
	_, e = s.Commit("device-a", "r", nil)
	wantErr(t, "commit", e, CodeUnavailable)
	if removed, remaining := s.Prune(); removed != 0 || remaining != 0 {
		t.Fatalf("prune: %d %d", removed, remaining)
	}
}

// finish commits one report whose manifest says it was created at minute m
// of 2026-11-14, so retention has an order to go by.
func finish(t *testing.T, s *FSStore, key string, at time.Time) string {
	t.Helper()
	m := manifest(key, appSection())
	m.CreatedAt = at.Format(time.RFC3339Nano)
	id := mustBegin(t, s, "device-a", m)
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	mustCommit(t, s, "device-a", id)
	return id
}

func TestPruneKeepsTheNewestTwenty(t *testing.T) {
	s, dir := newStore(t)
	var ids []string
	for i := 0; i < 22; i++ {
		ids = append(ids, finish(t, s, fmt.Sprintf("idem-%04d", i), time.Date(2026, 11, 14, 0, i, 0, 0, time.UTC)))
	}
	removed, remaining := s.Prune()
	if removed != 2 || remaining != 20 {
		t.Fatalf("prune: %d removed, %d remaining", removed, remaining)
	}
	left := reportIDs(t, dir)
	if len(left) != 20 || strings.Contains(strings.Join(left, " "), ids[0]) || !strings.Contains(strings.Join(left, " "), ids[21]) {
		t.Fatalf("left: %v", left)
	}
	var index struct {
		Keys map[string]string `json:"keys"`
	}
	readJSON(t, filepath.Join(dir, indexName), &index)
	if _, ok := index.Keys[indexKey("device-a", "idem-0000")]; ok {
		t.Fatal("the removed report is still in the index")
	}
	if _, ok := index.Keys[indexKey("device-a", "idem-0021")]; !ok {
		t.Fatal("the newest report lost its key")
	}
}

func TestPruneLeavesInflightAlone(t *testing.T) {
	s, dir := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-inflight", appSection()))
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	if removed, _ := s.Prune(); removed != 0 {
		t.Fatalf("removed %d", removed)
	}
	if left := reportIDs(t, dir); len(left) != 1 || left[0] != id {
		t.Fatalf("left: %v", left)
	}
}

func TestAppendices(t *testing.T) {
	s, _ := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-appendix", appSection()))
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	hostLog := "{\"code\":\"rpc.served\",\"side\":\"host\"}\n"
	stored := mustCommit(t, s, "device-a", id, Appendix{Name: "host.log", Content: []byte(hostLog)})
	if len(stored.Sections) != 2 || stored.Sections[1].Name != "host.log" || stored.Bytes != int64(len(appText)+len(hostLog)) {
		t.Fatalf("stored: %+v", stored)
	}
	if data, _ := os.ReadFile(filepath.Join(stored.WrittenTo, "host.log.jsonl")); string(data) != hostLog {
		t.Fatalf("host.log.jsonl: %q", data)
	}
	summary, _ := os.ReadFile(filepath.Join(stored.WrittenTo, "summary.txt"))
	if !strings.Contains(string(summary), "host.log") || !strings.Contains(string(summary), "宿主补进") {
		t.Fatalf("summary: %q", summary)
	}

	// A name the phone declared, or a bad name, is refused, never overwritten.
	second := mustBegin(t, s, "device-a", manifest("idem-second", appSection()))
	mustPut(t, s, "device-a", second, "app.log", 0, appText)
	_, e := s.Commit("device-a", second, []Appendix{{Name: "app.log", Content: []byte("x")}})
	wantErr(t, "colliding appendix", e, CodeInvalidRequest)
	_, e = s.Commit("device-a", second, []Appendix{{Name: "../evil", Content: []byte("x")}})
	wantErr(t, "bad appendix name", e, CodeInvalidRequest)
	_, e = s.Commit("device-a", second, []Appendix{{Name: "host.log", Content: make([]byte, MaxAppendixBytes+1)}})
	wantErr(t, "appendix over budget", e, CodeTooLarge)
	// The refused commits left the report usable.
	mustCommit(t, s, "device-a", second)
}

func TestIndexCorruptionSelfHeals(t *testing.T) {
	s, dir := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-corrupt", appSection()))
	if err := os.WriteFile(filepath.Join(dir, indexName), []byte("这不是 JSON"), 0o644); err != nil {
		t.Fatal(err)
	}
	reopened := clockStore(t, dir, &clock{now: time.Now()})
	again, _, e := reopened.Begin("device-a", manifest("idem-corrupt", appSection()))
	if e != nil {
		t.Fatal(e)
	}
	if again == id {
		t.Fatal("a damaged index cannot deduplicate; the key must make a new report")
	}
	// The old directory is still there: the user's data is not lost.
	if _, err := os.Stat(filepath.Join(dir, id)); err != nil {
		t.Fatalf("the old report is gone: %v", err)
	}
}

func TestConcurrentBeginMakesOneReport(t *testing.T) {
	s, dir := newStore(t)
	const n = 8
	var wg sync.WaitGroup
	ids := make([]string, n)
	for i := range ids {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id, _, e := s.Begin("device-a", manifest("idem-concurrent", appSection()))
			if e != nil {
				t.Error(e)
				return
			}
			ids[i] = id
		}(i)
	}
	wg.Wait()
	for _, id := range ids[1:] {
		if id != ids[0] {
			t.Fatalf("two reports for one key: %v", ids)
		}
	}
	if left := reportIDs(t, dir); len(left) != 1 {
		t.Fatalf("left: %v", left)
	}
}

func TestSameKeyIsPerDeviceAndSurvivesRestart(t *testing.T) {
	s, dir := newStore(t)
	m := manifest("idem-shared", appSection())
	first := mustBegin(t, s, "device-a", m)
	second := mustBegin(t, s, "device-b", m)
	if first == second {
		t.Fatal("two devices got one report")
	}
	mustPut(t, s, "device-a", first, "app.log", 0, appText)

	reopened := clockStore(t, dir, &clock{now: time.Now()})
	resumedA, receivedA, e := reopened.Begin("device-a", m)
	if e != nil || resumedA != first || len(receivedA) != 1 {
		t.Fatalf("device-a: %s %v %v", resumedA, receivedA, e)
	}
	resumedB, receivedB, e := reopened.Begin("device-b", m)
	if e != nil || resumedB != second || len(receivedB) != 0 {
		t.Fatalf("device-b: %s %v %v", resumedB, receivedB, e)
	}
}

func TestOwnershipIsEnforced(t *testing.T) {
	for _, committed := range []bool{false, true} {
		s, dir := newStore(t)
		id := mustBegin(t, s, "device-a", manifest("idem-own", appSection()))
		mustPut(t, s, "device-a", id, "app.log", 0, appText)
		if committed {
			mustCommit(t, s, "device-a", id)
		}
		before := snapshot(t, dir)
		chunk := ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}
		_, e := s.Manifest("device-b", id)
		wantErr(t, "manifest", e, CodeForbidden)
		sameSnapshot(t, before, snapshot(t, dir))
		wantErr(t, "chunk", s.PutChunk("device-b", id, chunk), CodeForbidden)
		sameSnapshot(t, before, snapshot(t, dir))
		_, e = s.Commit("device-b", id, nil)
		wantErr(t, "commit", e, CodeForbidden)
		sameSnapshot(t, before, snapshot(t, dir))
		wantErr(t, "abort", s.Abort("device-b", id), CodeForbidden)
		sameSnapshot(t, before, snapshot(t, dir))
		m, e := s.Manifest("device-a", id)
		if e != nil || m.IdempotencyKey != "idem-own" {
			t.Fatalf("the owner reads its own manifest: %v %v", m, e)
		}
	}
}

// rewriteManifest edits what the disk says about a report, as an older
// version or a damaged disk might have left it.
func rewriteManifest(t *testing.T, dir, id string, edit func(m map[string]any)) {
	t.Helper()
	path := filepath.Join(dir, id, "manifest.json")
	var m map[string]any
	readJSON(t, path, &m)
	edit(m)
	data, _ := json.Marshal(m)
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestLegacyReportBelongsToNobody(t *testing.T) {
	s, dir := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-legacy", appSection()))
	rewriteManifest(t, dir, id, func(m map[string]any) { delete(m, "owner_device_id") })
	reopened := clockStore(t, dir, &clock{now: time.Now()})
	before := snapshot(t, dir)
	_, e := reopened.Manifest("device-a", id)
	wantErr(t, "manifest", e, CodeForbidden)
	wantErr(t, "chunk", reopened.PutChunk("device-a", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}), CodeForbidden)
	_, e = reopened.Commit("device-a", id, nil)
	wantErr(t, "commit", e, CodeForbidden)
	wantErr(t, "abort", reopened.Abort("device-a", id), CodeForbidden)
	sameSnapshot(t, before, snapshot(t, dir))
}

func TestIndexToSomeoneElsesReportRefusesANewOne(t *testing.T) {
	for _, owner := range []string{"device-b", ""} {
		s, dir := newStore(t)
		id := mustBegin(t, s, "device-a", manifest("idem-foreign", appSection()))
		rewriteManifest(t, dir, id, func(m map[string]any) {
			if owner == "" {
				delete(m, "owner_device_id")
				return
			}
			m["owner_device_id"] = owner
		})
		reopened := clockStore(t, dir, &clock{now: time.Now()})
		before := snapshot(t, dir)
		_, _, e := reopened.Begin("device-a", manifest("idem-foreign", appSection()))
		wantErr(t, "begin over a foreign index target", e, CodeForbidden)
		sameSnapshot(t, before, snapshot(t, dir))
	}
}

// budgetManifest declares bytes without making the test upload them.
func budgetManifest(key string, bytes int64) *Manifest {
	return manifest("budget-"+key, Section{Name: "app.log", Encoding: "utf8", Bytes: bytes, SHA256: shaHex("budget"), Chunks: 1})
}

func TestQuotaTwoPerDeviceAndResumeIsFree(t *testing.T) {
	s, _ := newStore(t)
	a := mustBegin(t, s, "device-a", manifest("quota-key-a", appSection()))
	mustBegin(t, s, "device-a", manifest("quota-key-b", appSection()))
	_, _, e := s.Begin("device-a", manifest("quota-key-c", appSection()))
	wantErr(t, "third report", e, CodeRateLimited)
	// Resuming an accepted key is not a new slot.
	again, _, e := s.Begin("device-a", manifest("quota-key-a", appSection()))
	if e != nil || again != a {
		t.Fatalf("resume: %s %v", again, e)
	}
	// An aborted report gives its slot back.
	if e := s.Abort("device-a", a); e != nil {
		t.Fatal(e)
	}
	mustBegin(t, s, "device-a", manifest("quota-key-d", appSection()))
}

func TestStaleReportYieldsItsSlot(t *testing.T) {
	c := &clock{now: time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)}
	dir := filepath.Join(t.TempDir(), "reports")
	s := clockStore(t, dir, c)
	a := mustBegin(t, s, "device-a", manifest("stale-key-a", appSection()))
	c.now = c.now.Add(time.Minute)
	mustBegin(t, s, "device-a", manifest("stale-key-b", appSection()))
	// Nothing stale yet: the phone is refused.
	_, _, e := s.Begin("device-a", manifest("stale-key-c", appSection()))
	wantErr(t, "third report", e, CodeRateLimited)
	// Half an hour without a chunk: the oldest one gives its slot up.
	c.now = c.now.Add(StaleAfter)
	mustBegin(t, s, "device-a", manifest("stale-key-c", appSection()))
	left := reportIDs(t, dir)
	if strings.Contains(strings.Join(left, " "), a) {
		t.Fatalf("the stale report %s is still on disk: %v", a, left)
	}
	if len(left) != 2 {
		t.Fatalf("left: %v", left)
	}
}

func TestBudgetIsSharedAndSurvivesRestart(t *testing.T) {
	s, dir := newStore(t)
	first := mustBegin(t, s, "device-a", budgetManifest("a", MaxActiveBytes/2))
	mustBegin(t, s, "device-b", budgetManifest("b", MaxActiveBytes/2))
	reopened := clockStore(t, dir, &clock{now: time.Now()})
	_, _, e := reopened.Begin("device-c", budgetManifest("c", 1))
	wantErr(t, "over the budget", e, CodeTooLarge)
	if again, _, e := reopened.Begin("device-a", budgetManifest("a", MaxActiveBytes/2)); e != nil || again != first {
		t.Fatalf("resume at the limit: %s %v", again, e)
	}
	if e := reopened.Abort("device-a", first); e != nil {
		t.Fatal(e)
	}
	mustBegin(t, reopened, "device-c", budgetManifest("c", MaxActiveBytes/2))
}

func TestUploadIsNotChargedTwiceAndCommitReleases(t *testing.T) {
	s, _ := newStore(t)
	first := mustBegin(t, s, "device-a", manifest("idem-charge", appSection()))
	mustBegin(t, s, "device-b", budgetManifest("b", MaxActiveBytes/2))
	mustBegin(t, s, "device-c", budgetManifest("c", MaxActiveBytes/2-int64(len(appText))))
	// The budget is exactly full; the small report can still upload.
	mustPut(t, s, "device-a", first, "app.log", 0, appText)
	mustPut(t, s, "device-a", first, "app.log", 0, appText)
	parts, _ := filepath.Glob(filepath.Join(s.Dir(), first, ".tmp", "*.part"))
	if len(parts) != 1 {
		t.Fatalf("a re-sent chunk was stored twice: %v", parts)
	}
	mustCommit(t, s, "device-a", first)
	// Commit gave its bytes back; one byte over is still refused.
	mustBegin(t, s, "device-d", budgetManifest("d", int64(len(appText))))
	_, _, e := s.Begin("device-e", budgetManifest("e", 1))
	wantErr(t, "one byte over", e, CodeTooLarge)
}

func TestTTL(t *testing.T) {
	c := &clock{now: time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)}
	dir := filepath.Join(t.TempDir(), "reports")
	s := clockStore(t, dir, c)
	// The client's created_at is a century out: the server's clock decides.
	m := manifest("idem-ttl", appSection())
	m.CreatedAt = "2099-01-01T00:00:00.000Z"
	first := mustBegin(t, s, "device-a", m)
	c.now = c.now.Add(ActiveTTL - time.Millisecond)
	mustPut(t, s, "device-a", first, "app.log", 0, appText)
	if again, _, e := s.Begin("device-a", m); e != nil || again != first {
		t.Fatalf("a millisecond before the TTL: %s %v", again, e)
	}
	c.now = c.now.Add(time.Millisecond)
	_, e := s.Manifest("device-a", first)
	wantErr(t, "manifest", e, CodeNotFound)
	_, e = s.Commit("device-a", first, nil)
	wantErr(t, "commit", e, CodeNotFound)
	wantErr(t, "chunk", s.PutChunk("device-a", first, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}), CodeNotFound)
	if e := s.Abort("device-a", first); e != nil {
		t.Fatalf("abort of an expired report: %v", e)
	}
	if e := s.Abort("device-a", first); e != nil {
		t.Fatalf("abort twice: %v", e)
	}
	if next := mustBegin(t, s, "device-a", m); next == first {
		t.Fatal("the expired report was resumed")
	}
}

func TestForeignDeviceOnExpiredReportChangesNothing(t *testing.T) {
	c := &clock{now: time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)}
	dir := filepath.Join(t.TempDir(), "reports")
	s := clockStore(t, dir, c)
	id := mustBegin(t, s, "device-a", manifest("idem-expired", appSection()))
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	c.now = c.now.Add(ActiveTTL + time.Minute)
	before := snapshot(t, dir)
	_, e := s.Manifest("device-b", id)
	wantErr(t, "manifest", e, CodeForbidden)
	wantErr(t, "chunk", s.PutChunk("device-b", id, ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}), CodeForbidden)
	wantErr(t, "abort", s.Abort("device-b", id), CodeForbidden)
	sameSnapshot(t, before, snapshot(t, dir))
}

func TestPruneRemovesTheExpiredAndOrphans(t *testing.T) {
	c := &clock{now: time.Date(2026, 11, 17, 0, 0, 0, 0, time.UTC)}
	dir := filepath.Join(t.TempDir(), "reports")
	s := clockStore(t, dir, c)
	expired := mustBegin(t, s, "device-a", manifest("idem-expired-inflight", appSection()))
	// A directory that never got a manifest, as a crash between mkdir and
	// the write leaves behind, old by the store's clock.
	orphan := filepath.Join(dir, "orphan", ".tmp")
	if err := os.MkdirAll(orphan, 0o755); err != nil {
		t.Fatal(err)
	}
	old := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	_ = os.Chtimes(orphan, old, old)
	_ = os.Chtimes(filepath.Dir(orphan), old, old)
	c.now = c.now.Add(2 * time.Hour)
	kept := mustBegin(t, s, "device-b", manifest("idem-kept-inflight", appSection()))
	// The first is past the TTL, the second an hour short of it.
	c.now = c.now.Add(ActiveTTL - time.Hour)
	removed, _ := s.Prune()
	left := reportIDs(t, dir)
	if removed != 2 || len(left) != 1 || left[0] != kept {
		t.Fatalf("removed %d, left %v (expired %s)", removed, left, expired)
	}
	// The kept report is still usable, and the store's books followed.
	mustPut(t, s, "device-b", kept, "app.log", 0, appText)
	mustCommit(t, s, "device-b", kept)
}

func TestNothingFollowsASymlink(t *testing.T) {
	s, dir := newStore(t)
	id := mustBegin(t, s, "device-a", manifest("idem-symlink", appSection()))
	mustPut(t, s, "device-a", id, "app.log", 0, appText)
	outside := t.TempDir()
	target := filepath.Join(outside, "elsewhere.txt")
	if err := os.WriteFile(target, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A symlink where a report directory should be is not a report.
	if err := os.Symlink(outside, filepath.Join(dir, "linked-report")); err != nil {
		t.Skipf("symlinks need a privilege this machine does not grant: %v", err)
	}
	if list, e := s.List(); e != nil || len(list) != 0 {
		t.Fatalf("a symlink was listed: %v %v", list, e)
	}
	wantErr(t, "chunk through a symlinked report", s.PutChunk("device-a", "linked-report", ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex("x"), Text: "x"}), CodeUnavailable)
	_, e := s.Commit("device-a", "linked-report", nil)
	wantErr(t, "commit through a symlinked report", e, CodeUnavailable)

	// A symlink where the manifest should be proves nothing either, and its
	// target is left alone. The books in memory are not re-read, so this is
	// what a restart makes of the directory.
	manifestPath := filepath.Join(dir, id, "manifest.json")
	if err := os.Remove(manifestPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, manifestPath); err != nil {
		t.Skipf("symlinks need a privilege this machine does not grant: %v", err)
	}
	reopened := clockStore(t, dir, &clock{now: time.Now()})
	_, e = reopened.Manifest("device-a", id)
	wantErr(t, "manifest through a symlink", e, CodeUnavailable)
	wantErr(t, "chunk through a symlinked manifest", reopened.PutChunk("device-a", id,
		ChunkInput{Section: "app.log", Index: 0, SHA256: shaHex(appText), Text: appText}), CodeUnavailable)
	if data, _ := os.ReadFile(target); string(data) != "x" {
		t.Fatalf("the link's target was changed: %q", data)
	}
}

func TestListIsNewestFirstWithoutContent(t *testing.T) {
	s, _ := newStore(t)
	older := finish(t, s, "idem-list-older", time.Date(2026, 11, 14, 1, 0, 0, 0, time.UTC))
	newer := finish(t, s, "idem-list-newer", time.Date(2026, 11, 15, 1, 0, 0, 0, time.UTC))
	// An unfinished report is not listed.
	mustBegin(t, s, "device-a", manifest("idem-list-open", appSection()))
	list, e := s.List()
	if e != nil || len(list) != 2 || list[0].ReportID != newer || list[1].ReportID != older {
		t.Fatalf("list: %+v %v", list, e)
	}
	data, _ := json.Marshal(list)
	if strings.Contains(string(data), "sync.link") {
		t.Fatal("the list carries log content")
	}
	if list[0].Owner != "device-a" || list[0].Bytes != int64(len(appText)) || list[0].App["platform"] != "android" {
		t.Fatalf("info: %+v", list[0])
	}
}
