// The desktop's own half of a report, brought in at commit: the window of
// the mobile relay's log (host.log) and the machine in one line
// (host.sysinfo). Everything written here passes RedactText first, so both
// halves of a report are scrubbed alike: the phone's logger masks the same
// shapes at record time (apps/mobile/lib/log/log_redact.dart).
package diagreport

import (
	"bytes"
	"encoding/json"
	"os"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/yetone/alma/server-go/internal/sysinfo"
)

// The relay log's lines are "2026-12-29T12:34:56.789Z LEVEL message"; the
// plain level has no prefix (mobilerelay/tunnel.go, Logger.Log).
const (
	tsLayout   = "2006-01-02T15:04:05.000Z"
	hostScope  = "relay"
	hostCode   = "host.log"
	tailSlack  = 64 * 1024 // room for the lines around the window
	lineBuffer = 256 * 1024
)

var levelPrefix = regexp.MustCompile(`^(ERROR|WARN|INFO|LOG) `)

var secrets = []*regexp.Regexp{
	regexp.MustCompile(`Bearer\s+[A-Za-z0-9._~+/=-]+`),
	regexp.MustCompile(`\bsk-[A-Za-z0-9._-]{8,}`),
	regexp.MustCompile(`\b[A-Za-z0-9+/]{64,}={0,2}`),
	regexp.MustCompile(`(?i)\b(api[_-]?key|token|secret|password|authorization)(\s*[:=]\s*["']?)[^\s"',;&]{4,}`),
}

// RedactText masks what looks like a credential. The first three shapes are
// the phone logger's; the fourth catches "token=…" in free text.
func RedactText(s string) string {
	for i, re := range secrets {
		if i == 3 {
			s = re.ReplaceAllString(s, "$1$2«redacted»")
			continue
		}
		s = re.ReplaceAllString(s, "«redacted»")
	}
	return s
}

// logLine is one line of the relay log.
type logLine struct {
	at    time.Time
	ok    bool // the line carries a timestamp
	level string
	text  string
	seq   int64 // where the line starts in its file
}

func parseLine(b []byte) logLine {
	l := logLine{level: "info"}
	if len(b) >= len(tsLayout) {
		if at, err := time.Parse(tsLayout, string(b[:len(tsLayout)])); err == nil {
			l.at, l.ok = at, true
			b = b[len(tsLayout):]
			if len(b) > 0 && b[0] == ' ' {
				b = b[1:]
			}
		}
	}
	if m := levelPrefix.FindSubmatch(b); m != nil {
		l.level = strings.ToLower(string(m[1]))
		if l.level == "log" {
			l.level = "info"
		}
		b = b[len(m[0]):]
	}
	l.text = string(bytes.TrimSuffix(b, []byte("\r")))
	return l
}

// TailFile is an AppendixSource over a log whose lines start with a UTC
// timestamp, oldest first: paths are the current file and its rotations,
// newest first. It reads from the end of the file and never loads more than
// the window needs.
type TailFile struct {
	name  string
	paths []string
	// Redact passes each line's text before it is written; nil keeps it.
	Redact func(string) string
}

// NewTailFile makes the source; paths are newest first.
func NewTailFile(name string, paths ...string) *TailFile {
	return &TailFile{name: name, paths: paths}
}

func (t *TailFile) Name() string { return t.name }

func (t *TailFile) clean(s string) string {
	if t.Redact != nil {
		return t.Redact(s)
	}
	return s
}

func (t *TailFile) entry(l logLine, last time.Time) HostLogEntry {
	return HostLogEntry{V: 1, Seq: l.seq, At: last.UTC().Format(time.RFC3339Nano), Side: "host",
		Level: l.level, Code: hostCode, Scope: hostScope, Data: map[string]any{"line": t.clean(l.text)}}
}

// Read returns the lines at or after since, oldest first, as JSONL of
// HostLogEntry. A missing file is an empty window, not an error: the relay
// log exists only once the relay has written to it.
func (t *TailFile) Read(since time.Time, maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		return nil, nil
	}
	// Per file, newest first, the lines of the window in their own order.
	var files [][]logLine
	total := 0
	for _, path := range t.paths {
		lines := tailLines(path, maxBytes+tailSlack)
		// The window starts after the newest line that is older than since.
		start := 0
		for i := len(lines) - 1; i >= 0; i-- {
			if lines[i].ok && lines[i].at.Before(since) {
				start = i + 1
				break
			}
		}
		files = append(files, lines[start:])
		for _, l := range lines[start:] {
			total += len(l.text)
		}
		if total >= maxBytes {
			break
		}
	}
	var out bytes.Buffer
	last := time.Now().UTC()
	for fi := len(files) - 1; fi >= 0; fi-- { // oldest file first
		for _, l := range files[fi] {
			if l.ok {
				last = l.at
			}
			b, err := json.Marshal(t.entry(l, last))
			if err != nil {
				continue
			}
			// Whole lines only: a line that no longer fits ends the window.
			if out.Len()+len(b)+1 > maxBytes {
				return out.Bytes(), nil
			}
			out.Write(b)
			out.WriteByte('\n')
		}
	}
	return out.Bytes(), nil
}

// Entries is Read for the live tail: up to max lines of the newest file
// that start after the byte offset afterSeq, and where to continue from.
// The offsets are the sequence numbers: stable while the file lives, reset
// by a rotation, which the next afterSeq past the end absorbs.
func (t *TailFile) Entries(afterSeq int64, max int) ([]HostLogEntry, int64) {
	out := make([]HostLogEntry, 0, min(max, 64))
	if len(t.paths) == 0 || max <= 0 {
		return out, afterSeq
	}
	f, err := os.Open(t.paths[0])
	if err != nil {
		return out, afterSeq
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return out, afterSeq
	}
	if afterSeq < 0 || afterSeq > info.Size() {
		afterSeq = 0 // rotated or truncated since the last poll
	}
	if _, err := f.Seek(afterSeq, 0); err != nil {
		return out, afterSeq
	}
	buf := make([]byte, min(info.Size()-afterSeq, int64(lineBuffer)))
	n, _ := f.Read(buf)
	data := buf[:n]
	// A line still being written has no newline yet: it waits for the next poll.
	end := bytes.LastIndexByte(data, '\n')
	if end < 0 {
		return out, afterSeq
	}
	next := afterSeq
	last := time.Now().UTC()
	for _, raw := range bytes.Split(data[:end], []byte("\n")) {
		if len(raw) == 0 {
			next++
			continue
		}
		l := parseLine(raw)
		l.seq = next
		next += int64(len(raw)) + 1
		if l.ok {
			last = l.at
		}
		out = append(out, t.entry(l, last))
		if len(out) >= max {
			break
		}
	}
	return out, next
}

// tailLines is the end of the file, as lines with their offsets, oldest
// first. The first line is dropped when it is only the tail of a line.
func tailLines(path string, limit int) []logLine {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	var offset int64
	if size := info.Size(); size > int64(limit) {
		offset = size - int64(limit)
		if _, err := f.Seek(offset, 0); err != nil {
			return nil
		}
	}
	buf := make([]byte, min(info.Size()-offset, int64(limit)))
	n, err := f.Read(buf)
	if n == 0 && err != nil {
		return nil
	}
	data := buf[:n]
	var lines []logLine
	for _, raw := range bytes.Split(data, []byte("\n")) {
		raw = bytes.TrimSuffix(raw, []byte("\r"))
		if len(raw) == 0 {
			offset += 1
			continue
		}
		l := parseLine(raw)
		l.seq = offset
		// A line without a timestamp right after a cut is the rest of an
		// older line; one in the middle is a continuation and stays.
		if offset == 0 || len(lines) > 0 || l.ok {
			lines = append(lines, l)
		}
		offset += int64(len(raw)) + 1
	}
	// The last line may still be being written; a timestamped one is complete enough.
	return lines
}

// Sysinfo is the desktop in one line: what a reader of a report needs to
// know about the machine, and nothing that identifies it.
type Sysinfo struct {
	Machine sysinfo.Machine
}

// NewSysinfo reads this machine.
func NewSysinfo() *Sysinfo { return &Sysinfo{Machine: sysinfo.Local()} }

func (s *Sysinfo) Name() string { return "host.sysinfo" }

// Read is the one line; since means nothing to it.
func (s *Sysinfo) Read(_ time.Time, maxBytes int) ([]byte, error) {
	m := s.Machine
	if m.Cores == nil {
		m = sysinfo.Local()
	}
	cores := max(1, m.Cores())
	line := map[string]any{"at": time.Now().UTC().Format(time.RFC3339Nano), "os": runtime.GOOS,
		"arch": runtime.GOARCH, "go": runtime.Version(), "cores": cores}
	if m.GOOS != "windows" && m.Load1 != nil {
		line["load"] = max(0, min(1, m.Load1()/float64(cores)))
	}
	if m.TotalMem != nil {
		total := m.TotalMem()
		line["mem_total"] = total
		if m.FreeMem != nil {
			if free := m.FreeMem(); free < total {
				line["mem_used"] = total - free
			}
		}
	}
	data, err := json.Marshal(line)
	if err != nil {
		return nil, err
	}
	data = append(data, '\n')
	if maxBytes > 0 && len(data) > maxBytes {
		return nil, nil
	}
	return data, nil
}

// HostBuild is the host_build of the host-log route: what the desktop is.
func HostBuild() map[string]any {
	return map[string]any{"product": "alma-server", "go": runtime.Version(), "os": runtime.GOOS,
		"arch": runtime.GOARCH, "report_schema": Schema}
}
