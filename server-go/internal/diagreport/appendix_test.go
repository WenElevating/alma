package diagreport

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeLines(t *testing.T, path string, lines ...string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// entries decodes a JSONL window into its lines and levels.
func entries(t *testing.T, data []byte) ([]string, []string) {
	t.Helper()
	var lines, levels []string
	for _, raw := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if raw == "" {
			continue
		}
		var e HostLogEntry
		if err := json.Unmarshal([]byte(raw), &e); err != nil {
			t.Fatalf("a line is not JSON: %q %v", raw, err)
		}
		if e.Side != "host" || e.Code != hostCode || e.Scope != hostScope || e.V != 1 {
			t.Fatalf("shape: %+v", e)
		}
		line, _ := e.Data["line"].(string)
		lines = append(lines, line)
		levels = append(levels, e.Level)
	}
	return lines, levels
}

func TestRedactText(t *testing.T) {
	long := strings.Repeat("A", 70) + "=="
	cases := []struct{ in, want string }{
		{"Authorization: Bearer abc.DEF-123", "Authorization: «redacted»"},
		{"key sk-abcdefghijklmnop rest", "key «redacted» rest"},
		{"blob " + long + " end", "blob «redacted» end"},
		{`token=abcd1234 and api_key: "xyz123"`, `token=«redacted» and api_key: "«redacted»"`},
		{"relay: phone tunnel ab12 opened; 3 open", "relay: phone tunnel ab12 opened; 3 open"},
		{"GET /api/threads?fields=list -> 200 in 12ms", "GET /api/threads?fields=list -> 200 in 12ms"},
	}
	for _, c := range cases {
		if got := RedactText(c.in); got != c.want {
			t.Fatalf("RedactText(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestTailFileReadKeepsTheWindowInOrder(t *testing.T) {
	dir := t.TempDir()
	t0 := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	at := func(d time.Duration) string { return t0.Add(d).Format(tsLayout) }
	// The rotation holds the older lines; the current file the newer ones
	// and a continuation line without a timestamp.
	writeLines(t, filepath.Join(dir, "mobile-relay.log.1"),
		at(0)+" relay: first",
		at(time.Minute)+" WARN relay: second")
	writeLines(t, filepath.Join(dir, "mobile-relay.log"),
		at(2*time.Minute)+" relay: third",
		at(3*time.Minute)+" ERROR relay: fourth",
		"    continued without a time")
	tail := NewTailFile("host.log", filepath.Join(dir, "mobile-relay.log"), filepath.Join(dir, "mobile-relay.log.1"))

	data, err := tail.Read(t0.Add(time.Minute), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	lines, levels := entries(t, data)
	want := []string{"relay: second", "relay: third", "relay: fourth", "    continued without a time"}
	if strings.Join(lines, "|") != strings.Join(want, "|") {
		t.Fatalf("lines: %v", lines)
	}
	if strings.Join(levels, "|") != "warn|info|error|info" {
		t.Fatalf("levels: %v", levels)
	}
	// Each entry says when; the continuation borrows the time before it.
	var last HostLogEntry
	for _, raw := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		_ = json.Unmarshal([]byte(raw), &last)
	}
	if want := at(3 * time.Minute); !strings.HasPrefix(last.At, want[:19]) {
		t.Fatalf("the continuation's time: %s, want %s", last.At, want)
	}

	// A later window starts later; a window before everything is all of it.
	data, _ = tail.Read(t0.Add(3*time.Minute), 1<<20)
	if lines, _ = entries(t, data); len(lines) != 2 {
		t.Fatalf("late window: %v", lines)
	}
	data, _ = tail.Read(t0.Add(-time.Hour), 1<<20)
	if lines, _ = entries(t, data); len(lines) != 5 {
		t.Fatalf("early window: %v", lines)
	}
	// The window ends on a whole line.
	data, _ = tail.Read(t0.Add(-time.Hour), 150)
	if lines, _ = entries(t, data); len(lines) == 0 || len(lines) == 5 {
		t.Fatalf("a small window should hold some whole lines: %v", lines)
	}
}

func TestTailFileReadOfNothingIsNothing(t *testing.T) {
	dir := t.TempDir()
	tail := NewTailFile("host.log", filepath.Join(dir, "missing.log"), filepath.Join(dir, "missing.log.1"))
	data, err := tail.Read(time.Now().Add(-time.Hour), 4096)
	if err != nil || len(data) != 0 {
		t.Fatalf("missing file: %q %v", data, err)
	}
	if data, _ := tail.Read(time.Now(), 0); len(data) != 0 {
		t.Fatalf("no budget: %q", data)
	}
}

func TestTailFileRedactsBeforeWriting(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	writeLines(t, filepath.Join(dir, "mobile-relay.log"),
		now.Format(tsLayout)+" relay: got Bearer abc.def-123 from the phone")
	tail := NewTailFile("host.log", filepath.Join(dir, "mobile-relay.log"))
	tail.Redact = RedactText
	data, _ := tail.Read(now.Add(-time.Minute), 4096)
	if strings.Contains(string(data), "abc.def-123") || !strings.Contains(string(data), "«redacted»") {
		t.Fatalf("not redacted: %s", data)
	}
	plain := NewTailFile("host.log", filepath.Join(dir, "mobile-relay.log"))
	data, _ = plain.Read(now.Add(-time.Minute), 4096)
	if !strings.Contains(string(data), "Bearer abc.def-123") {
		t.Fatalf("without the hook the text is kept: %s", data)
	}
}

func TestTailFileEntriesFollowsTheFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mobile-relay.log")
	now := time.Now().UTC()
	line := func(i int) string {
		return now.Add(time.Duration(i)*time.Second).Format(tsLayout) + " relay: line " + string(rune('0'+i))
	}
	writeLines(t, path, line(0), line(1), line(2))
	tail := NewTailFile("host.log", path)

	got, next := tail.Entries(0, 10)
	if len(got) != 3 || got[2].Data["line"] != "relay: line 2" || next != int64(len(line(0))+len(line(1))+len(line(2))+3) {
		t.Fatalf("first poll: %d entries, next %d", len(got), next)
	}
	if got[1].Seq != int64(len(line(0))+1) {
		t.Fatalf("seq is the offset: %d", got[1].Seq)
	}
	// A line still being written waits for its newline.
	f, _ := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o644)
	_, _ = f.WriteString(line(3)[:20])
	f.Close()
	if got, n := tail.Entries(next, 10); len(got) != 0 || n != next {
		t.Fatalf("half a line: %d entries, next %d", len(got), n)
	}
	writeLines(t, path, line(0), line(1), line(2), line(3))
	if got, n := tail.Entries(next, 10); len(got) != 1 || got[0].Data["line"] != "relay: line 3" || n <= next {
		t.Fatalf("after the newline: %d entries, next %d", len(got), n)
	}
	// The cap holds; an offset past the end means the file was rotated.
	if got, _ := tail.Entries(0, 2); len(got) != 2 {
		t.Fatalf("cap: %d", len(got))
	}
	// An offset past the end means the file was rotated: read from the start.
	if got, n := tail.Entries(1<<30, 10); len(got) != 4 || n == 1<<30 || n <= 0 {
		t.Fatalf("past the end: %d entries, next %d", len(got), n)
	}
	if got, _ := tail.Entries(0, 0); len(got) != 0 {
		t.Fatalf("max 0: %d", len(got))
	}
}

func TestSysinfoIsOneLineThatNamesNobody(t *testing.T) {
	data, err := NewSysinfo().Read(time.Time{}, 4096)
	if err != nil || len(data) == 0 || data[len(data)-1] != '\n' || strings.Count(string(data), "\n") != 1 {
		t.Fatalf("sysinfo: %q %v", data, err)
	}
	var line map[string]any
	if err := json.Unmarshal(data, &line); err != nil {
		t.Fatal(err)
	}
	if cores, _ := line["cores"].(float64); cores < 1 {
		t.Fatalf("cores: %v", line)
	}
	if line["os"] == "" || line["arch"] == "" || line["go"] == "" {
		t.Fatalf("identity: %v", line)
	}
	for k := range line {
		if k == "hostname" || k == "label" {
			t.Fatalf("the machine is identified by %s", k)
		}
	}
	if NewSysinfo().Name() != "host.sysinfo" {
		t.Fatal("name")
	}
	if b := HostBuild(); b["product"] != "alma-server" || b["report_schema"] != Schema {
		t.Fatalf("host build: %v", b)
	}
}
