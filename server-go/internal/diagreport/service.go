// The protocol's meaning: phase dispatch, idempotency, error classification
// and one traceable line per outcome. Nothing here touches the disk (the
// store does) or checks shape (the contract did); this file only turns the
// four phases into store actions, brings the desktop's own half in at
// commit, and keeps the retention work off the phone's request path.
package diagreport

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync/atomic"
	"time"
)

// AppendixSource is a section the desktop adds to a report at commit, such
// as its own log window. Name may not be one the phone declared.
type AppendixSource interface {
	Name() string
	// Read returns the section's content for the window since since, at
	// most maxBytes. A source that is not about a window ignores since.
	Read(since time.Time, maxBytes int) ([]byte, error)
}

// Service answers the report phases for one store.
type Service struct {
	Store      *FSStore
	Appendices []AppendixSource
	// Redact passes an appendix's text before it is written; nil keeps it.
	Redact func(string) string
	Now    func() time.Time
	Log    func(string)

	// What Register wires in: the phone routes stay shut while fromPhone
	// is nil; hostLog also feeds the host-log route.
	fromPhone func(*http.Request) bool
	ownerOf   func(*http.Request) string
	hostLog   *TailFile

	pruning atomic.Bool // one prune at a time
}

// Log codes, the gateway's: only ids, sections, sizes and times, never content.
const (
	codeStart    = "log.report.start"
	codeReceived = "log.report.received"
	codeFailed   = "log.report.failed"
	codePruned   = "log.report.pruned"
)

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Service) logf(format string, a ...any) {
	if s.Log != nil {
		s.Log("[diagreport] " + fmt.Sprintf(format, a...))
	}
}

// record writes one outcome as a code and a JSON object, the way the
// gateway's log hub does, so both ends can be grepped the same.
func (s *Service) record(code string, data map[string]any) {
	b, err := json.Marshal(data)
	if err != nil {
		b = []byte(`{}`)
	}
	s.logf("%s %s", code, b)
}

// Report runs one phase for the device owner and returns what the client
// gets back: a begin, chunk, commit or abort receipt.
func (s *Service) Report(owner string, args *Args) (any, *Error) {
	if s.Store == nil {
		return nil, fail(CodeUnavailable)
	}
	result, e := s.dispatch(owner, args)
	if e != nil {
		data := map[string]any{"phase": args.Phase, "code": e.Code}
		if args.Phase != "begin" {
			data["report_id"] = args.ReportID
		}
		if e.Field != "" {
			data["field"] = e.Field
		}
		if e.Detail != "" {
			data["detail"] = e.Detail
		}
		s.record(codeFailed, data)
		return nil, e
	}
	return result, nil
}

func (s *Service) dispatch(owner string, args *Args) (any, *Error) {
	switch args.Phase {
	case "begin":
		return s.begin(owner, args.Manifest)
	case "chunk":
		return s.chunk(owner, args)
	case "commit":
		return s.commit(owner, args.ReportID)
	case "abort":
		return s.abort(owner, args.ReportID)
	}
	return nil, fail(CodeInvalidRequest)
}

func (s *Service) begin(owner string, m *Manifest) (any, *Error) {
	id, received, e := s.Store.Begin(owner, m)
	if e != nil {
		return nil, e
	}
	if received == nil {
		received = []ChunkRef{}
	}
	var chunks int
	for _, sec := range m.Sections {
		chunks += sec.Chunks
	}
	names := make([]string, 0, len(m.Sections))
	for _, sec := range m.Sections {
		names = append(names, sec.Name)
	}
	// resumed tells a fresh report from one that only fills in what is missing.
	s.record(codeStart, map[string]any{"report_id": id, "reason": m.Reason, "sections": names,
		"bytes": m.DeclaredBytes(), "chunks": chunks, "resumed": len(received), "truncated": m.Truncated != nil && *m.Truncated})
	return map[string]any{"report_id": id, "max_chunk_bytes": MaxChunkBytes, "received": received}, nil
}

func (s *Service) chunk(owner string, args *Args) (any, *Error) {
	if e := s.Store.PutChunk(owner, args.ReportID, ChunkInput{Section: args.Section, Index: args.Index,
		SHA256: args.SHA256, Text: args.Text, Base64: args.Base64}); e != nil {
		return nil, e
	}
	return map[string]any{"received": args.Index}, nil
}

// commit finishes the report and adds the desktop's own sections when the
// phone asked for a window. An appendix that cannot be read is left out: a
// report with one section less beats no report at all.
func (s *Service) commit(owner, id string) (any, *Error) {
	m, e := s.Store.Manifest(owner, id)
	if e != nil {
		return nil, e
	}
	var appendices []Appendix
	if m.HostWindowMinutes != nil && *m.HostWindowMinutes > 0 && len(s.Appendices) > 0 {
		since := s.now().Add(-time.Duration(*m.HostWindowMinutes) * time.Minute)
		budget := MaxAppendixBytes
		for _, src := range s.Appendices {
			content, err := src.Read(since, budget)
			if err != nil {
				s.logf("appendix %s skipped: %v", src.Name(), err)
				continue
			}
			if len(content) == 0 {
				continue
			}
			if len(content) > budget {
				content = content[:budget]
			}
			budget -= len(content)
			appendices = append(appendices, Appendix{Name: src.Name(), Content: content})
		}
	}
	stored, e := s.Store.Commit(owner, id, appendices)
	if e != nil {
		return nil, e
	}
	names := make([]string, 0, len(stored.Sections))
	for _, sec := range stored.Sections {
		names = append(names, sec.Name)
	}
	s.record(codeReceived, map[string]any{"report_id": stored.ReportID, "bytes": stored.Bytes,
		"sections": names, "written_to": stored.WrittenTo})
	// Retention is housekeeping: it runs after the phone has its receipt, and
	// a failure there cannot turn a stored report into a failed one.
	s.pruneSoon()
	return stored, nil
}

func (s *Service) abort(owner, id string) (any, *Error) {
	if e := s.Store.Abort(owner, id); e != nil {
		return nil, e
	}
	s.record(codeFailed, map[string]any{"report_id": id, "aborted": true})
	return map[string]any{"aborted": true}, nil
}

// pruneSoon runs Prune in the background unless it is already running.
func (s *Service) pruneSoon() {
	if !s.pruning.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer s.pruning.Store(false)
		s.Prune()
	}()
}

// Prune applies the retention policy and says what it removed.
func (s *Service) Prune() (removed, remaining int) {
	if s.Store == nil {
		return 0, 0
	}
	removed, remaining = s.Store.Prune()
	if removed > 0 {
		s.record(codePruned, map[string]any{"removed": removed, "remaining": remaining})
	}
	return removed, remaining
}
