// Package diagreport receives diagnostic log reports from a paired phone
// over Alma's end-to-end encrypted tunnel and stores them on this computer.
//
// It is the Go counterpart of the mobile gateway's reporting/ (the logReport
// RPC, wire minor 15): the same four phases, manifest, limits and error
// codes, so a report looks the same whichever way the phone is paired. The
// contract lives in mobile-gateway/protocol/src/log.ts; contract_lock_test.go
// fails when the two drift apart.
//
// Layers: contract.go checks shape, service.go gives the phases their
// meaning, store.go is the only file that touches the disk, http.go is the
// only one that knows status codes and headers, and appendix.go brings the
// desktop's own half of a report.
package diagreport

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"time"
)

// Limits and shape rules, mirroring LOG_REPORT_* in the protocol.
const (
	Group = "diagnostics" // the route group in ALMA_GO_ROUTES

	Schema        = 1
	MaxChunkBytes = 96 * 1024
	MaxBytes      = 8 * 1024 * 1024
	MaxChunks     = 128
	MaxSections   = 8
	Keep          = 20
	MaxTotalBytes = 64 * 1024 * 1024
	// MaxControlBytes is MAX_CONTROL_BYTES: one request's whole JSON.
	MaxControlBytes = 256 * 1024
)

// Error codes, as the gateway's wire() sends them.
const (
	CodeInvalidRequest = "INVALID_REQUEST"
	CodeForbidden      = "FORBIDDEN"
	CodeNotFound       = "REPORT_NOT_FOUND"
	CodeConflict       = "REPORT_CONFLICT"
	CodeIncomplete     = "REPORT_INCOMPLETE"
	CodeTooLarge       = "PAYLOAD_TOO_LARGE"
	CodeRateLimited    = "RATE_LIMITED"
	CodeUnavailable    = "REPORT_UNAVAILABLE"
)

var (
	sectionNameRe = regexp.MustCompile(`^[a-z][a-z0-9._-]{0,63}$`)
	idempotencyRe = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,128}$`)
	hexSHA256Re   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	idRe          = regexp.MustCompile(`^[a-zA-Z0-9_.:-]+$`)
	reasons       = map[string]bool{"manual": true, "sync-lag": true, "crash": true, "update": true, "other": true}
	encodings     = map[string]bool{"utf8": true, "base64": true}
)

// Error is a protocol failure: Code is what the client branches on, Field
// and Detail only go to the log.
type Error struct {
	Code   string
	Field  string
	Detail string
}

func (e *Error) Error() string {
	switch {
	case e.Field != "":
		return e.Code + ": manifest 字段不合法：" + e.Field
	case e.Detail != "":
		return e.Code + ": " + e.Detail
	}
	return e.Code
}

// AsError reports whether err is a protocol Error and returns it.
func AsError(err error) (*Error, bool) {
	e, ok := err.(*Error)
	return e, ok
}

func fail(code string) *Error { return &Error{Code: code} }

func failDetail(code, format string, a ...any) *Error {
	return &Error{Code: code, Detail: fmt.Sprintf(format, a...)}
}

func invalid(field string) *Error { return &Error{Code: CodeInvalidRequest, Field: field} }

// Section is LogReportSection: what a section says about itself before its
// content arrives.
type Section struct {
	Name     string `json:"name"`
	Encoding string `json:"encoding"`
	Bytes    int64  `json:"bytes"`
	SHA256   string `json:"sha256"`
	Chunks   int    `json:"chunks"`
	Lines    *int64 `json:"lines,omitempty"`
}

// Manifest is LogReportManifest, the phone's description of one report.
type Manifest struct {
	Schema            int            `json:"schema"`
	IdempotencyKey    string         `json:"idempotency_key"`
	CreatedAt         string         `json:"created_at"`
	Reason            string         `json:"reason"`
	Sections          []Section      `json:"sections"`
	App               map[string]any `json:"app"`
	State             map[string]any `json:"state,omitempty"`
	Redactions        []string       `json:"redactions,omitempty"`
	Truncated         *bool          `json:"truncated,omitempty"`
	HostWindowMinutes *int64         `json:"host_window_minutes,omitempty"`
}

// DeclaredBytes sums the sections' bytes.
func (m *Manifest) DeclaredBytes() int64 {
	var n int64
	for _, s := range m.Sections {
		n += s.Bytes
	}
	return n
}

// Args is LogReportArgs: one phase's request.
type Args struct {
	Phase    string
	Manifest *Manifest
	ReportID string
	Section  string
	Index    int64
	SHA256   string
	// Exactly one of Text and Base64 is set for a chunk.
	Text   string
	Base64 string
}

// ParseArgs validates an untrusted request body. A malformed shape is
// INVALID_REQUEST; a shape that is fine but over budget is
// PAYLOAD_TOO_LARGE, so the client can tell a bug from a budget.
func ParseArgs(body []byte) (*Args, *Error) {
	if len(body) > MaxControlBytes {
		return nil, fail(CodeTooLarge)
	}
	var raw any
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fail(CodeInvalidRequest)
	}
	r, ok := raw.(map[string]any)
	if !ok {
		return nil, fail(CodeInvalidRequest)
	}
	phase, _ := r["phase"].(string)
	switch phase {
	case "begin":
		m, e := parseManifest(r["manifest"])
		if e != nil {
			return nil, e
		}
		return &Args{Phase: "begin", Manifest: m}, nil
	case "chunk":
		return parseChunk(r)
	case "commit", "abort":
		id, e := parseID(r["report_id"])
		if e != nil {
			return nil, e
		}
		return &Args{Phase: phase, ReportID: id}, nil
	}
	return nil, fail(CodeInvalidRequest)
}

func parseChunk(r map[string]any) (*Args, *Error) {
	id, e := parseID(r["report_id"])
	if e != nil {
		return nil, e
	}
	section, _ := r["section"].(string)
	if !sectionNameRe.MatchString(section) {
		return nil, fail(CodeInvalidRequest)
	}
	sha, _ := r["sha256"].(string)
	if !hexSHA256Re.MatchString(sha) {
		return nil, fail(CodeInvalidRequest)
	}
	index, ok := count(r["index"], MaxChunks-1)
	if !ok {
		return nil, fail(CodeInvalidRequest)
	}
	text, hasText := r["text"]
	b64, hasBase64 := r["base64"]
	if hasText == hasBase64 {
		return nil, fail(CodeInvalidRequest)
	}
	args := &Args{Phase: "chunk", ReportID: id, Section: section, Index: index, SHA256: sha}
	if hasText {
		s, ok := text.(string)
		if !ok {
			return nil, fail(CodeInvalidRequest)
		}
		if len(s) > MaxChunkBytes {
			return nil, fail(CodeTooLarge)
		}
		args.Text = s
		return args, nil
	}
	s, ok := b64.(string)
	if !ok {
		return nil, fail(CodeInvalidRequest)
	}
	// The decoded size is 3/4 of the encoded length less padding: judge by
	// that bound, without decoding first.
	padding := 0
	if bytes.HasSuffix([]byte(s), []byte("==")) {
		padding = 2
	} else if bytes.HasSuffix([]byte(s), []byte("=")) {
		padding = 1
	}
	if decoded := int(math.Floor(float64(len(s))/4*3)) - padding; decoded < 0 || decoded > MaxChunkBytes {
		return nil, fail(CodeTooLarge)
	}
	args.Base64 = s
	return args, nil
}

func parseManifest(v any) (*Manifest, *Error) {
	r, ok := v.(map[string]any)
	if !ok {
		return nil, invalid("manifest")
	}
	if schema, ok := count(r["schema"], Schema); !ok || schema != Schema {
		return nil, invalid("schema")
	}
	key, _ := r["idempotency_key"].(string)
	if !idempotencyRe.MatchString(key) {
		return nil, invalid("idempotency_key")
	}
	created, _ := r["created_at"].(string)
	if _, err := time.Parse(time.RFC3339Nano, created); err != nil {
		return nil, invalid("created_at")
	}
	reason, _ := r["reason"].(string)
	if !reasons[reason] {
		return nil, invalid("reason")
	}
	raw, ok := r["sections"].([]any)
	if !ok || len(raw) == 0 {
		return nil, invalid("sections")
	}
	if len(raw) > MaxSections {
		return nil, fail(CodeTooLarge)
	}
	m := &Manifest{Schema: Schema, IdempotencyKey: key, CreatedAt: created, Reason: reason,
		Sections: make([]Section, 0, len(raw))}
	names := map[string]bool{}
	var bytes, chunks int64
	for _, item := range raw {
		s, e := parseSection(item)
		if e != nil {
			return nil, e
		}
		if names[s.Name] {
			return nil, invalid("sections[].name 重复")
		}
		names[s.Name] = true
		m.Sections = append(m.Sections, s)
		bytes += s.Bytes
		chunks += int64(s.Chunks)
	}
	if bytes > MaxBytes || chunks > MaxChunks {
		return nil, fail(CodeTooLarge)
	}
	if v, exists := r["state"]; exists {
		state, ok := v.(map[string]any)
		if !ok {
			return nil, invalid("state")
		}
		m.State = state
	}
	if v, exists := r["redactions"]; exists {
		items, ok := v.([]any)
		if !ok || len(items) > 16 {
			return nil, invalid("redactions")
		}
		for _, item := range items {
			s, ok := item.(string)
			if !ok || len(s) == 0 || len(s) > 64 {
				return nil, invalid("redactions[]")
			}
			m.Redactions = append(m.Redactions, s)
		}
	}
	if v, exists := r["truncated"]; exists {
		b, ok := v.(bool)
		if !ok {
			return nil, invalid("truncated")
		}
		m.Truncated = &b
	}
	if v, exists := r["host_window_minutes"]; exists {
		n, ok := count(v, 120)
		if !ok {
			return nil, invalid("host_window_minutes")
		}
		m.HostWindowMinutes = &n
	}
	app, e := parseApp(r["app"])
	if e != nil {
		return nil, e
	}
	m.App = app
	return m, nil
}

func parseSection(v any) (Section, *Error) {
	r, ok := v.(map[string]any)
	if !ok {
		return Section{}, invalid("sections[]")
	}
	name, _ := r["name"].(string)
	if !sectionNameRe.MatchString(name) {
		return Section{}, invalid("sections[].name")
	}
	encoding, _ := r["encoding"].(string)
	if !encodings[encoding] {
		return Section{}, invalid("sections[].encoding")
	}
	// A bad shape is INVALID_REQUEST, over budget PAYLOAD_TOO_LARGE.
	bytes, ok := count(r["bytes"], maxSafeInt)
	if !ok {
		return Section{}, invalid("sections[].bytes")
	}
	if bytes > MaxBytes {
		return Section{}, fail(CodeTooLarge)
	}
	sha, _ := r["sha256"].(string)
	if !hexSHA256Re.MatchString(sha) {
		return Section{}, invalid("sections[].sha256")
	}
	chunks, ok := count(r["chunks"], maxSafeInt)
	if !ok || chunks < 1 {
		return Section{}, invalid("sections[].chunks")
	}
	if chunks > MaxChunks {
		return Section{}, fail(CodeTooLarge)
	}
	s := Section{Name: name, Encoding: encoding, Bytes: bytes, SHA256: sha, Chunks: int(chunks)}
	if v, exists := r["lines"]; exists {
		lines, ok := count(v, maxSafeInt)
		if !ok {
			return Section{}, invalid("sections[].lines")
		}
		s.Lines = &lines
	}
	return s, nil
}

func parseApp(v any) (map[string]any, *Error) {
	r, ok := v.(map[string]any)
	if !ok {
		return nil, invalid("app")
	}
	for _, key := range []string{"version", "protocol", "platform"} {
		s, _ := r[key].(string)
		if len(s) == 0 || len(s) > 64 {
			return nil, invalid("app." + key)
		}
	}
	if _, ok := r["debug"].(bool); !ok {
		return nil, invalid("app.debug")
	}
	return r, nil
}

// parseID is the protocol's id(): a short non-blank token.
func parseID(v any) (string, *Error) {
	s, ok := v.(string)
	if !ok || len(bytes.TrimSpace([]byte(s))) == 0 || len(s) > 200 || !idRe.MatchString(s) {
		return "", fail(CodeInvalidRequest)
	}
	return s, nil
}

const maxSafeInt = int64(1)<<53 - 1

// count accepts a non-negative safe integer no larger than max.
func count(v any, max int64) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || f < 0 || f > float64(max) {
		return 0, false
	}
	return int64(f), true
}

// HostLogEntry is one line of the desktop's own log as a phone reads it:
// the shape of a host LogEntry, which is what tailHostLogs expects.
type HostLogEntry struct {
	V     int            `json:"v"`
	Seq   int64          `json:"seq"`
	At    string         `json:"at"`
	Mono  int64          `json:"mono"`
	Side  string         `json:"side"`
	Level string         `json:"level"`
	Code  string         `json:"code"`
	Scope string         `json:"scope"`
	Data  map[string]any `json:"data"`
}

// StatusOf maps a code to the HTTP status that carries it over Alma's
// tunnel, where the phone sees the status and a small JSON body.
func StatusOf(code string) int {
	switch code {
	case CodeInvalidRequest:
		return http.StatusBadRequest
	case CodeForbidden:
		return http.StatusForbidden
	case CodeNotFound:
		return http.StatusNotFound
	case CodeConflict, CodeIncomplete:
		return http.StatusConflict
	case CodeTooLarge:
		return http.StatusRequestEntityTooLarge
	case CodeRateLimited:
		return http.StatusTooManyRequests
	case CodeUnavailable:
		return http.StatusServiceUnavailable
	}
	return http.StatusInternalServerError
}
