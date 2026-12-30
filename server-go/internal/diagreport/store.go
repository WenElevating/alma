// The file-system adapter: the only code in this package that touches the
// disk. The layout under the root is the gateway's (<logs.dir>/reports), so
// one report reads the same whichever way the phone was paired:
//
//	index.json                   { version, keys: { "<owner, key>": report_id } }
//	<report_id>/manifest.json    the phone's manifest + owner_device_id, received_at, committed, stored
//	<report_id>/.tmp/<section>.<index>.<sha256>.part
//	<report_id>/<section>.jsonl  a finished UTF-8 section (JSONL, readable as is)
//	<report_id>/<section>.bin    a finished binary section
//	<report_id>/summary.txt      one page a person can read
//
// Three invariants, each pinned by store_test.go:
//  1. A report is usable only once its manifest says committed: a half-built
//     directory left by a crash is never taken for a report.
//  2. Parts are named by their sha, so "same index, other sha" is a conflict
//     without a lookup and "same index, same sha" is idempotent for free.
//  3. Every path is built here, and both the id and the section name pass a
//     whitelist (the contract already did once); nothing follows a symlink.
//
// Where the gateway's store scans every report on each chunk, this one keeps
// its books in memory: begin reserves the declared bytes and the device's
// slot, a chunk is one write, and the disk is inventoried at open, begin,
// commit and prune only.
//
// Locks: an operation takes FSStore.mu, then (still holding it) the report's
// own mutex, and lets FSStore.mu go before any file work. Nothing takes
// FSStore.mu while holding a report's.
package diagreport

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// In-flight limits, the gateway's, and one rule of our own.
const (
	MaxActivePerDevice = 2
	MaxActiveBytes     = 16 * 1024 * 1024
	ActiveTTL          = 24 * time.Hour
	// StaleAfter is how long a report that received no chunk yields its
	// device's slot to the next one. The gateway holds the slot for the
	// whole TTL, so two abandoned uploads block the phone for a day.
	StaleAfter       = 30 * time.Minute
	MaxAppendixBytes = MaxBytes / 2
	maxIndexEntries  = 200
	copyBufferBytes  = 32 * 1024
)

var (
	safeReportID = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,200}$`)
	partFile     = regexp.MustCompile(`^([a-z][a-z0-9._-]{0,63})\.(\d{1,3})\.([a-f0-9]{64})\.part$`)
	finalFile    = regexp.MustCompile(`^[a-z][a-z0-9._-]{0,63}\.(jsonl|bin)$`)
	strayTmp     = regexp.MustCompile(`^[a-z][a-z0-9._-]{0,63}\.(jsonl|bin)\.tmp$`)
)

// StoredSection is one finished section's name and size.
type StoredSection struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
}

// StoredReport is the receipt of a committed report.
type StoredReport struct {
	ReportID  string          `json:"report_id"`
	WrittenTo string          `json:"written_to"`
	Bytes     int64           `json:"bytes"`
	Sections  []StoredSection `json:"sections"`
}

// ChunkRef names one chunk that is already on disk.
type ChunkRef struct {
	Section string `json:"section"`
	Index   int64  `json:"index"`
}

// ChunkInput is one chunk to store: Text and Base64 are exclusive.
type ChunkInput struct {
	Section string
	Index   int64
	SHA256  string
	Text    string
	Base64  string
}

// Appendix is a section the desktop adds at commit, such as its own log
// window. It is not among the phone's declared sections.
type Appendix struct {
	Name    string
	Content []byte
}

// ReportInfo is a committed report as the list route describes it: names,
// sizes and times, never content.
type ReportInfo struct {
	ReportID   string          `json:"report_id"`
	CreatedAt  string          `json:"created_at"`
	Reason     string          `json:"reason"`
	Owner      string          `json:"owner"`
	ReceivedAt int64           `json:"received_at"`
	Bytes      int64           `json:"bytes"`
	Sections   []StoredSection `json:"sections"`
	WrittenTo  string          `json:"written_to"`
	App        map[string]any  `json:"app,omitempty"`
}

// storedManifest is the manifest on disk: what the phone said and what we
// know about it since.
type storedManifest struct {
	Manifest
	// OwnerDeviceID is the trusted identity; only legacy reports lack it,
	// and no device operation may touch those.
	OwnerDeviceID string        `json:"owner_device_id,omitempty"`
	ReportID      string        `json:"report_id"`
	ReceivedAt    int64         `json:"received_at"`
	Committed     *bool         `json:"committed,omitempty"`
	Stored        *StoredReport `json:"stored,omitempty"`
}

func (m *storedManifest) committed() bool { return m.Committed != nil && *m.Committed }

func trusted(m *storedManifest) bool { return m.OwnerDeviceID != "" && m.ReceivedAt >= 0 }

// inflight is a report between begin and commit (or abort).
type inflight struct {
	mu           sync.Mutex
	m            *storedManifest
	parts        map[string]map[int64]string // section → index → sha on disk
	sectionBytes map[string]int64            // bytes on disk per section
	lastChunk    time.Time
}

// charged is what the report counts against the active budget.
func (r *inflight) charged() int64 {
	var n int64
	for _, b := range r.sectionBytes {
		n += b
	}
	return max(n, r.m.DeclaredBytes())
}

func (r *inflight) received() []ChunkRef {
	var out []ChunkRef
	if r.m.committed() {
		for _, s := range r.m.Sections {
			for i := int64(0); i < int64(s.Chunks); i++ {
				out = append(out, ChunkRef{Section: s.Name, Index: i})
			}
		}
		return out
	}
	for section, parts := range r.parts {
		for index := range parts {
			out = append(out, ChunkRef{Section: section, Index: index})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Section != out[j].Section {
			return out[i].Section < out[j].Section
		}
		return out[i].Index < out[j].Index
	})
	return out
}

// StoreOptions injects the clock and the log.
type StoreOptions struct {
	Now func() time.Time
	Log func(string)
}

// FSStore is the report store under one directory.
type FSStore struct {
	root string
	now  func() time.Time
	log  func(string)

	mu       sync.Mutex
	index    map[string]string    // indexKey(owner, key) → report id
	order    []string             // the same keys, oldest first
	active   map[string]*inflight // report id → in-flight report
	reserved int64                // bytes of reports no device owns
}

// OpenFS returns the store under root. An empty root means there is no log
// directory: every phase then answers REPORT_UNAVAILABLE rather than
// dropping the user's report.
func OpenFS(root string, opts StoreOptions) (*FSStore, *Error) {
	s := &FSStore{root: root, now: opts.Now, log: opts.Log,
		index: map[string]string{}, active: map[string]*inflight{}}
	if s.now == nil {
		s.now = time.Now
	}
	if s.log == nil {
		s.log = func(string) {}
	}
	if root == "" {
		return s, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if e := s.loadLocked(); e != nil {
		return nil, e
	}
	return s, nil
}

// Available reports whether there is a directory to write to.
func (s *FSStore) Available() bool { return s.root != "" }

// Dir is the store's directory ("" when unavailable).
func (s *FSStore) Dir() string { return s.root }

// ---- file helpers, all relative to the root --------------------------------

func (s *FSStore) open() (*os.Root, *Error) {
	if s.root == "" {
		return nil, fail(CodeUnavailable)
	}
	// The first report makes the directory.
	root, err := os.OpenRoot(s.root)
	if err != nil && notExist(err) {
		if mkErr := os.MkdirAll(s.root, 0o755); mkErr == nil {
			root, err = os.OpenRoot(s.root)
		}
	}
	if err != nil {
		return nil, s.ioFail("open report root", err)
	}
	return root, nil
}

func notExist(err error) bool { return err != nil && errors.Is(err, fs.ErrNotExist) }

// ioFail turns an I/O failure into REPORT_UNAVAILABLE and keeps a protocol
// error as it is.
func (s *FSStore) ioFail(what string, err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	if err != nil {
		s.log("[diagreport] " + what + ": " + err.Error())
	}
	return fail(CodeUnavailable)
}

func indexKey(owner, key string) string { return owner + "\x00" + key }

func readDir(root *os.Root, name string) ([]fs.DirEntry, error) {
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return f.ReadDir(-1)
}

// readRegular reads a regular file that is not a symlink.
func readRegular(root *os.Root, name string) ([]byte, *Error, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fail(CodeUnavailable), nil
	}
	data, err := root.ReadFile(name)
	return data, nil, err
}

func writeNew(root *os.Root, name string, data []byte) error {
	if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
		return err
	}
	f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	return cerr
}

// writeAtomic writes name through name+".tmp" and a rename.
func writeAtomic(root *os.Root, name string, data []byte) error {
	if err := writeNew(root, name+".tmp", data); err != nil {
		return err
	}
	return root.Rename(name+".tmp", name)
}

// measurement is what a directory holds, without reading any of it.
type measurement struct {
	bytes    int64
	newest   time.Time
	hasFinal bool
}

func measure(root *os.Root, name string) measurement {
	var m measurement
	entries, err := readDir(root, name)
	if err != nil {
		return m
	}
	for _, e := range entries {
		child := name + "/" + e.Name()
		switch {
		case e.IsDir():
			sub := measure(root, child)
			m.bytes += sub.bytes
			if sub.newest.After(m.newest) {
				m.newest = sub.newest
			}
			m.hasFinal = m.hasFinal || sub.hasFinal
		case e.Type().IsRegular():
			info, err := e.Info()
			if err != nil {
				continue
			}
			m.bytes += info.Size()
			if info.ModTime().After(m.newest) {
				m.newest = info.ModTime()
			}
			m.hasFinal = m.hasFinal || finalFile.MatchString(e.Name()) || e.Name() == "summary.txt"
		}
	}
	return m
}

func newReportID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40 // version 4
	b[8] = b[8]&0x3f | 0x80 // variant 10
	h := hex.EncodeToString(b[:])
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:], nil
}

// decodeBase64 is Buffer.from(s, 'base64'): either alphabet, padding optional.
func decodeBase64(s string) ([]byte, error) {
	s = strings.TrimRight(strings.NewReplacer("-", "+", "_", "/").Replace(s), "=")
	return base64.RawStdEncoding.DecodeString(s)
}

// ---- manifests ----------------------------------------------------------------

// readManifest reads and checks <id>/manifest.json.
func (s *FSStore) readManifest(root *os.Root, id string) (*storedManifest, *Error) {
	if !safeReportID.MatchString(id) {
		return nil, fail(CodeInvalidRequest)
	}
	info, err := root.Lstat(id)
	if err != nil {
		if notExist(err) {
			return nil, fail(CodeNotFound)
		}
		return nil, s.ioFail("stat report", err)
	}
	if !info.IsDir() {
		return nil, fail(CodeUnavailable)
	}
	data, e, err := readRegular(root, id+"/manifest.json")
	if e != nil {
		return nil, e
	}
	if err != nil {
		// A directory that is there proves no ownership.
		return nil, fail(CodeUnavailable)
	}
	var m storedManifest
	if err := json.Unmarshal(data, &m); err != nil || m.ReportID != id {
		return nil, fail(CodeUnavailable)
	}
	// The phone's half must still be a manifest we would accept; our own
	// facts stay out of that check.
	public, _ := json.Marshal(map[string]any{"phase": "begin", "manifest": m.Manifest})
	if _, e := ParseArgs(public); e != nil {
		return nil, fail(CodeUnavailable)
	}
	return &m, nil
}

// checkOwned is the gateway's ownedManifest: the caller must be the report's
// device, the report must be trusted, and a committed one must still have
// every file it claims.
func (s *FSStore) checkOwned(root *os.Root, m *storedManifest, owner string) *Error {
	if m.OwnerDeviceID != owner {
		return fail(CodeForbidden)
	}
	if !trusted(m) || (m.Stored != nil && m.Committed == nil) {
		return fail(CodeUnavailable)
	}
	if m.committed() {
		if !s.filesComplete(root, m) {
			return fail(CodeUnavailable)
		}
		return nil
	}
	if s.now().Sub(time.UnixMilli(m.ReceivedAt)) >= ActiveTTL {
		return fail(CodeNotFound)
	}
	return nil
}

func suffixOf(m *storedManifest, name string) string {
	for _, sec := range m.Sections {
		if sec.Name == name && sec.Encoding == "base64" {
			return ".bin"
		}
	}
	return ".jsonl"
}

// filesComplete checks that every finished section is there with its size,
// and that the receipt adds up.
func (s *FSStore) filesComplete(root *os.Root, m *storedManifest) bool {
	stored := m.Stored
	if stored == nil || stored.ReportID != m.ReportID || stored.Sections == nil {
		return false
	}
	var sum int64
	seen := map[string]bool{}
	for _, sec := range stored.Sections {
		if !sectionNameRe.MatchString(sec.Name) || seen[sec.Name] || sec.Bytes < 0 {
			return false
		}
		seen[sec.Name] = true
		info, err := root.Lstat(m.ReportID + "/" + sec.Name + suffixOf(m, sec.Name))
		if err != nil || !info.Mode().IsRegular() || info.Size() != sec.Bytes {
			return false
		}
		sum += sec.Bytes
	}
	if sum != stored.Bytes {
		return false
	}
	for _, sec := range m.Sections {
		if !seen[sec.Name] {
			return false
		}
	}
	return true
}

// ---- index.json ---------------------------------------------------------------

const indexName = "index.json"

func readIndex(root *os.Root) (map[string]string, *Error) {
	data, e, err := readRegular(root, indexName)
	if e != nil {
		return nil, e
	}
	if err != nil {
		if notExist(err) {
			return map[string]string{}, nil
		}
		return nil, fail(CodeUnavailable)
	}
	var parsed struct {
		Keys map[string]string `json:"keys"`
	}
	// A damaged index is rebuilt empty: the directories are the truth.
	if json.Unmarshal(data, &parsed) != nil || parsed.Keys == nil {
		return map[string]string{}, nil
	}
	return parsed.Keys, nil
}

func (s *FSStore) writeIndexLocked(root *os.Root) *Error {
	// The idempotency index does not grow without end: the last 200 keys.
	for len(s.order) > maxIndexEntries {
		delete(s.index, s.order[0])
		s.order = s.order[1:]
	}
	data, _ := json.Marshal(map[string]any{"version": 1, "keys": s.index})
	if err := writeAtomic(root, indexName, data); err != nil {
		return s.ioFail("write index", err)
	}
	return nil
}

// dropIndexLocked forgets every key that points at id.
func (s *FSStore) dropIndexLocked(root *os.Root, id string) *Error {
	changed := false
	for k, v := range s.index {
		if v != id {
			continue
		}
		delete(s.index, k)
		for i, x := range s.order {
			if x == k {
				s.order = append(s.order[:i], s.order[i+1:]...)
				break
			}
		}
		changed = true
	}
	if !changed {
		return nil
	}
	return s.writeIndexLocked(root)
}

// ---- locks --------------------------------------------------------------------

// holdLocked is the in-flight report, or a read-only view of a finished one.
func (s *FSStore) holdLocked(root *os.Root, id string) (*inflight, *Error) {
	if r, ok := s.active[id]; ok {
		return r, nil
	}
	m, e := s.readManifest(root, id)
	if e != nil {
		return nil, e
	}
	return &inflight{m: m}, nil
}

// hold runs fn with the report's lock held and the store's lock let go;
// after, when fn succeeded, runs under the store's lock again for the
// bookkeeping.
func (s *FSStore) hold(id string, fn func(*os.Root, *inflight) *Error, after func(*inflight)) *Error {
	s.mu.Lock()
	root, e := s.open()
	if e != nil {
		s.mu.Unlock()
		return e
	}
	defer root.Close()
	r, e := s.holdLocked(root, id)
	if e != nil {
		s.mu.Unlock()
		return e
	}
	r.mu.Lock()
	s.mu.Unlock()
	e = fn(root, r)
	r.mu.Unlock()
	if e == nil && after != nil {
		s.mu.Lock()
		after(r)
		s.mu.Unlock()
	}
	return e
}

func (s *FSStore) chargedLocked() int64 {
	n := s.reserved
	for _, r := range s.active {
		n += r.charged()
	}
	return n
}

// removeLocked deletes a report: its directory, its bookkeeping and its keys.
func (s *FSStore) removeLocked(root *os.Root, id string) *Error {
	if err := root.RemoveAll(id); err != nil && !notExist(err) {
		return s.ioFail("remove report", err)
	}
	delete(s.active, id)
	return s.dropIndexLocked(root, id)
}

// ---- open: rebuild the books from the disk ------------------------------------

// loadLocked reads the index and every in-flight report back into memory.
func (s *FSStore) loadLocked() *Error {
	root, err := os.OpenRoot(s.root)
	if err != nil {
		if notExist(err) {
			return nil
		}
		return fail(CodeUnavailable)
	}
	defer root.Close()
	entries, err := readDir(root, ".")
	if err != nil {
		return s.ioFail("read report root", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !safeReportID.MatchString(name) {
			continue
		}
		m, e := s.readManifest(root, name)
		if e != nil {
			if e.Code == CodeInvalidRequest {
				continue
			}
			// No readable manifest: nobody's to evict, but its bytes still
			// count, so a damaged directory cannot be used to dodge the budget.
			s.reserved += measure(root, name).bytes
			continue
		}
		if m.committed() {
			continue
		}
		size := measure(root, name)
		if !trusted(m) || s.now().Sub(time.UnixMilli(m.ReceivedAt)) >= ActiveTTL {
			s.reserved += max(m.DeclaredBytes(), size.bytes)
			continue
		}
		r := &inflight{m: m, parts: map[string]map[int64]string{}, sectionBytes: map[string]int64{},
			lastChunk: time.UnixMilli(m.ReceivedAt)}
		s.scanParts(root, r)
		s.active[name] = r
	}
	keys, e := readIndex(root)
	if e != nil {
		return e
	}
	s.index = keys
	for k := range keys {
		s.order = append(s.order, k)
	}
	return nil
}

// scanParts fills a report's parts from its .tmp directory.
func (s *FSStore) scanParts(root *os.Root, r *inflight) {
	names, err := readDir(root, r.m.ReportID+"/.tmp")
	if err != nil {
		return
	}
	defs := map[string]Section{}
	for _, sec := range r.m.Sections {
		defs[sec.Name] = sec
	}
	for _, entry := range names {
		m := partFile.FindStringSubmatch(entry.Name())
		if m == nil || !entry.Type().IsRegular() {
			continue
		}
		def, ok := defs[m[1]]
		if !ok {
			continue
		}
		var index int64
		fmt.Sscanf(m[2], "%d", &index)
		if index < 0 || index >= int64(def.Chunks) {
			continue
		}
		if r.parts[m[1]] == nil {
			r.parts[m[1]] = map[int64]string{}
		}
		if r.parts[m[1]][index] != "" {
			continue // two shas for one index: putChunk settles it
		}
		r.parts[m[1]][index] = m[3]
		info, _ := entry.Info()
		if info != nil {
			r.sectionBytes[m[1]] += info.Size()
			if info.ModTime().After(r.lastChunk) {
				r.lastChunk = info.ModTime()
			}
		}
	}
}

// ---- begin ----------------------------------------------------------------------

// Begin creates this device's report, or resumes the one the same
// idempotency key already made: the same id comes back with the chunks that
// are on disk, so a retry only sends what is missing.
func (s *FSStore) Begin(owner string, m *Manifest) (string, []ChunkRef, *Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	root, e := s.open()
	if e != nil {
		return "", nil, e
	}
	defer root.Close()
	// The contract parsed this once; checking it here again is the gateway's
	// depth in defence for a caller that skipped it.
	public, _ := json.Marshal(map[string]any{"phase": "begin", "manifest": m})
	if _, e := ParseArgs(public); e != nil {
		return "", nil, e
	}

	key := indexKey(owner, m.IdempotencyKey)
	if id, ok := s.index[key]; ok {
		resumed, received, e := s.resumeLocked(root, id, owner)
		if e == nil {
			return resumed, received, nil
		}
		// Only a target that is gone lets the key make a new report.
		if e.Code != CodeNotFound {
			return "", nil, e
		}
		delete(s.index, key)
	}
	if e := s.reclaimExpiredLocked(root); e != nil {
		return "", nil, e
	}

	// The device's slots. A report that has received nothing for a while
	// gives its slot up rather than blocking the phone until the TTL.
	var mine []*inflight
	for _, r := range s.active {
		if r.m.OwnerDeviceID == owner {
			mine = append(mine, r)
		}
	}
	if len(mine) >= MaxActivePerDevice {
		var stale *inflight
		for _, r := range mine {
			if s.now().Sub(r.lastChunk) >= StaleAfter && (stale == nil || r.lastChunk.Before(stale.lastChunk)) {
				stale = r
			}
		}
		if stale == nil {
			return "", nil, fail(CodeRateLimited)
		}
		if e := s.removeLocked(root, stale.m.ReportID); e != nil {
			return "", nil, e
		}
	}
	if s.chargedLocked()+m.DeclaredBytes() > MaxActiveBytes {
		return "", nil, fail(CodeTooLarge)
	}

	id, err := newReportID()
	if err != nil {
		return "", nil, s.ioFail("report id", err)
	}
	if err := root.Mkdir(id, 0o755); err != nil {
		return "", nil, s.ioFail("create report", err)
	}
	stored := &storedManifest{Manifest: *m, OwnerDeviceID: owner, ReportID: id, ReceivedAt: s.now().UnixMilli()}
	data, _ := json.Marshal(stored)
	if err := writeAtomic(root, id+"/manifest.json", data); err != nil {
		_ = root.RemoveAll(id)
		return "", nil, s.ioFail("write manifest", err)
	}
	s.index[key] = id
	s.order = append(s.order, key)
	if e := s.writeIndexLocked(root); e != nil {
		_ = root.RemoveAll(id)
		delete(s.index, key)
		s.order = s.order[:len(s.order)-1]
		return "", nil, e
	}
	s.active[id] = &inflight{m: stored, parts: map[string]map[int64]string{}, sectionBytes: map[string]int64{},
		lastChunk: s.now()}
	return id, []ChunkRef{}, nil
}

// resumeLocked answers an earlier report of this key, or the reason it may
// not be resumed.
func (s *FSStore) resumeLocked(root *os.Root, id, owner string) (string, []ChunkRef, *Error) {
	if !safeReportID.MatchString(id) {
		return "", nil, fail(CodeUnavailable)
	}
	r, e := s.holdLocked(root, id)
	if e != nil {
		return "", nil, e
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if e := s.checkOwned(root, r.m, owner); e != nil {
		return "", nil, e
	}
	return id, r.received(), nil
}

// reclaimExpiredLocked removes in-flight reports past the TTL, whoever owns them.
func (s *FSStore) reclaimExpiredLocked(root *os.Root) *Error {
	for _, r := range s.active {
		if s.now().Sub(time.UnixMilli(r.m.ReceivedAt)) >= ActiveTTL {
			if e := s.removeLocked(root, r.m.ReportID); e != nil {
				return e
			}
		}
	}
	return nil
}

// ---- chunk ------------------------------------------------------------------------

// PutChunk stores one chunk. The same index and sha again is nothing; the
// same index with another sha is a conflict.
func (s *FSStore) PutChunk(owner, id string, c ChunkInput) *Error {
	return s.hold(id, func(root *os.Root, r *inflight) *Error {
		if e := s.checkOwned(root, r.m, owner); e != nil {
			return e
		}
		return s.writeChunk(root, r, c)
	}, nil)
}

func (s *FSStore) writeChunk(root *os.Root, r *inflight, c ChunkInput) *Error {
	m := r.m
	if m.committed() {
		return fail(CodeConflict)
	}
	var def *Section
	for i := range m.Sections {
		if m.Sections[i].Name == c.Section {
			def = &m.Sections[i]
		}
	}
	if def == nil {
		return fail(CodeInvalidRequest)
	}
	if c.Index < 0 || c.Index >= int64(def.Chunks) || !hexSHA256Re.MatchString(c.SHA256) {
		return fail(CodeInvalidRequest)
	}
	hasText, hasBase64 := c.Text != "", c.Base64 != ""
	if hasText == hasBase64 {
		return fail(CodeInvalidRequest)
	}
	var data []byte
	if hasText {
		data = []byte(c.Text)
	} else {
		var err error
		if data, err = decodeBase64(c.Base64); err != nil {
			return fail(CodeInvalidRequest)
		}
	}
	if int64(len(data)) > MaxChunkBytes {
		return fail(CodeTooLarge)
	}
	if digest := sha256.Sum256(data); hex.EncodeToString(digest[:]) != c.SHA256 {
		return fail(CodeConflict)
	}
	if r.parts == nil {
		r.parts = map[string]map[int64]string{}
	}
	if r.sectionBytes == nil {
		r.sectionBytes = map[string]int64{}
	}
	if r.parts[c.Section] == nil {
		r.parts[c.Section] = map[int64]string{}
	}
	if prev := r.parts[c.Section][c.Index]; prev != "" {
		if prev == c.SHA256 {
			return nil
		}
		return fail(CodeConflict)
	}
	if r.sectionBytes[c.Section]+int64(len(data)) > def.Bytes {
		return fail(CodeConflict)
	}
	name := fmt.Sprintf("%s/.tmp/%s.%d.%s.part", m.ReportID, c.Section, c.Index, c.SHA256)
	if err := writeAtomic(root, name, data); err != nil {
		return s.ioFail("write chunk", err)
	}
	r.parts[c.Section][c.Index] = c.SHA256
	r.sectionBytes[c.Section] += int64(len(data))
	r.lastChunk = s.now()
	return nil
}

// Manifest is the report's manifest once the caller has proved it owns it.
func (s *FSStore) Manifest(owner, id string) (*Manifest, *Error) {
	var out *Manifest
	e := s.hold(id, func(root *os.Root, r *inflight) *Error {
		if e := s.checkOwned(root, r.m, owner); e != nil {
			return e
		}
		copied := r.m.Manifest
		out = &copied
		return nil
	}, nil)
	return out, e
}

// ---- commit -----------------------------------------------------------------------

// Commit assembles the sections, checks them against the manifest, writes
// the finished files and marks the manifest committed. Committing a report
// that is already committed returns its receipt again.
func (s *FSStore) Commit(owner, id string, appendices []Appendix) (*StoredReport, *Error) {
	var stored *StoredReport
	e := s.hold(id, func(root *os.Root, r *inflight) *Error {
		if e := s.checkOwned(root, r.m, owner); e != nil {
			return e
		}
		if r.m.committed() {
			stored = r.m.Stored
			return nil
		}
		var e *Error
		stored, e = s.assemble(root, r, appendices)
		return e
	}, func(r *inflight) { delete(s.active, r.m.ReportID) })
	return stored, e
}

// assemble streams every section from its parts into a finished file,
// verifies it against the manifest, and publishes the whole report only once
// every section passed: a failure leaves no finished file behind. Memory is
// one chunk, whatever the section's size.
func (s *FSStore) assemble(root *os.Root, r *inflight, appendices []Appendix) (*StoredReport, *Error) {
	m := r.m
	id := m.ReportID
	names := map[string]bool{}
	for _, sec := range m.Sections {
		names[sec.Name] = true
	}
	var appendixBytes int64
	for _, a := range appendices {
		if !sectionNameRe.MatchString(a.Name) || names[a.Name] {
			return nil, fail(CodeInvalidRequest)
		}
		names[a.Name] = true
		appendixBytes += int64(len(a.Content))
		if appendixBytes > MaxAppendixBytes {
			return nil, fail(CodeTooLarge)
		}
	}

	var tmps []string
	discard := func() {
		for _, t := range tmps {
			_ = root.Remove(t)
		}
	}
	written := make([]StoredSection, 0, len(m.Sections)+len(appendices))
	var total int64
	buf := make([]byte, copyBufferBytes)
	for _, sec := range m.Sections {
		final := id + "/" + sec.Name + suffixOf(m, sec.Name)
		tmp := final + ".tmp"
		f, err := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
		if err != nil {
			discard()
			return nil, s.ioFail("create section", err)
		}
		tmps = append(tmps, tmp)
		hash := sha256.New()
		var n int64
		var missing []string
		for i := int64(0); i < int64(sec.Chunks); i++ {
			partSha := r.parts[sec.Name][i]
			if partSha == "" {
				missing = append(missing, fmt.Sprintf("%s#%d", sec.Name, i))
				continue
			}
			part, err := root.Open(fmt.Sprintf("%s/.tmp/%s.%d.%s.part", id, sec.Name, i, partSha))
			if err != nil {
				f.Close()
				discard()
				return nil, s.ioFail("open part", err)
			}
			k, err := io.CopyBuffer(io.MultiWriter(f, hash), part, buf)
			part.Close()
			if err != nil {
				f.Close()
				discard()
				return nil, s.ioFail("assemble section", err)
			}
			n += k
		}
		if err := f.Close(); err != nil {
			discard()
			return nil, s.ioFail("close section", err)
		}
		if len(missing) > 0 {
			discard()
			return nil, failDetail(CodeIncomplete, "缺分片：%s", strings.Join(missing, ", "))
		}
		if n != sec.Bytes {
			discard()
			return nil, fail(CodeConflict)
		}
		if n > MaxBytes {
			discard()
			return nil, fail(CodeTooLarge)
		}
		if hex.EncodeToString(hash.Sum(nil)) != sec.SHA256 {
			discard()
			return nil, fail(CodeConflict)
		}
		written = append(written, StoredSection{Name: sec.Name, Bytes: n})
		total += n
	}
	for _, a := range appendices {
		tmp := id + "/" + a.Name + ".jsonl.tmp"
		if err := writeNew(root, tmp, a.Content); err != nil {
			discard()
			return nil, s.ioFail("write appendix", err)
		}
		tmps = append(tmps, tmp)
		written = append(written, StoredSection{Name: a.Name, Bytes: int64(len(a.Content))})
		total += int64(len(a.Content))
	}
	// Everything checked: publish. Should a rename fail half-way, the
	// manifest still says not committed, so nothing here counts as a report.
	for _, tmp := range tmps {
		if err := root.Rename(tmp, strings.TrimSuffix(tmp, ".tmp")); err != nil {
			return nil, s.ioFail("publish section", err)
		}
	}
	stored := &StoredReport{ReportID: id, WrittenTo: filepath.Join(s.root, id), Bytes: total, Sections: written}
	if err := writeAtomic(root, id+"/summary.txt", []byte(summarize(stored.WrittenTo, m, stored))); err != nil {
		return nil, s.ioFail("write summary", err)
	}
	yes := true
	m.Committed, m.Stored = &yes, stored
	data, _ := json.Marshal(m)
	if err := writeAtomic(root, id+"/manifest.json", data); err != nil {
		return nil, s.ioFail("write manifest", err)
	}
	_ = root.RemoveAll(id + "/.tmp")
	return stored, nil
}

// ---- abort ------------------------------------------------------------------------

// Abort deletes a report that was never committed. Aborting one that is
// not there succeeds: a retried cancel must not fail.
func (s *FSStore) Abort(owner, id string) *Error {
	s.mu.Lock()
	defer s.mu.Unlock()
	root, e := s.open()
	if e != nil {
		return e
	}
	defer root.Close()
	if !safeReportID.MatchString(id) {
		return fail(CodeInvalidRequest)
	}
	r, e := s.holdLocked(root, id)
	if e != nil {
		if e.Code == CodeNotFound {
			return nil
		}
		return e
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if e := s.checkOwned(root, r.m, owner); e != nil {
		// This device's report that is past its TTL is as good as gone: the
		// cancel succeeds and takes the directory with it.
		if e.Code == CodeNotFound {
			return s.removeLocked(root, id)
		}
		return e
	}
	return s.removeLocked(root, id)
}

// ---- prune and list ---------------------------------------------------------------

// Prune removes what the retention policy is done with: in-flight reports
// past their TTL, the leftovers of finished ones, and the finished reports
// beyond Keep reports or MaxTotalBytes, oldest first. It returns how many
// reports it removed and how many finished ones remain.
func (s *FSStore) Prune() (removed, remaining int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	root, e := s.open()
	if e != nil {
		return 0, 0
	}
	defer root.Close()
	entries, err := readDir(root, ".")
	if err != nil {
		s.log(fmt.Sprintf("[diagreport] read report root: %v", err))
		return 0, 0
	}
	type finished struct {
		id    string
		at    time.Time
		bytes int64
	}
	var done []finished
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !safeReportID.MatchString(name) {
			continue
		}
		m, e := s.readManifest(root, name)
		if e != nil {
			// A directory that never became a report is garbage once older
			// than the TTL; one with finished files is kept for a person.
			size := measure(root, name)
			if !size.hasFinal && s.now().Sub(size.newest) >= ActiveTTL {
				if s.removeLocked(root, name) == nil {
					removed++
				}
			}
			continue
		}
		if m.committed() {
			_ = root.RemoveAll(name + "/.tmp")
			if files, err := readDir(root, name); err == nil {
				for _, f := range files {
					if strayTmp.MatchString(f.Name()) {
						_ = root.Remove(name + "/" + f.Name())
					}
				}
			}
			if m.Stored == nil {
				continue // damaged: kept, and nobody may call it a report
			}
			at, _ := time.Parse(time.RFC3339Nano, m.CreatedAt)
			done = append(done, finished{name, at, m.Stored.Bytes})
			continue
		}
		if trusted(m) && s.now().Sub(time.UnixMilli(m.ReceivedAt)) >= ActiveTTL {
			if s.removeLocked(root, name) == nil {
				removed++
			}
		}
	}
	sort.Slice(done, func(i, j int) bool { return done[i].at.After(done[j].at) })
	var total int64
	for _, f := range done {
		if remaining >= Keep || total+f.bytes > MaxTotalBytes {
			if s.removeLocked(root, f.id) == nil {
				removed++
			}
			continue
		}
		remaining++
		total += f.bytes
	}
	return removed, remaining
}

// List is the finished reports, newest first.
func (s *FSStore) List() ([]ReportInfo, *Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	root, e := s.open()
	if e != nil {
		return nil, e
	}
	defer root.Close()
	entries, err := readDir(root, ".")
	if err != nil {
		return nil, s.ioFail("read report root", err)
	}
	var out []ReportInfo
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || !safeReportID.MatchString(name) {
			continue
		}
		m, e := s.readManifest(root, name)
		if e != nil || !m.committed() || m.Stored == nil {
			continue
		}
		out = append(out, ReportInfo{ReportID: name, CreatedAt: m.CreatedAt, Reason: m.Reason, Owner: m.OwnerDeviceID,
			ReceivedAt: m.ReceivedAt, Bytes: m.Stored.Bytes, Sections: m.Stored.Sections, WrittenTo: m.Stored.WrittenTo, App: m.App})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, nil
}

// summarize is one page a person can read: ids, times, both ends, sections
// and sizes. No log content.
func summarize(dir string, m *storedManifest, stored *StoredReport) string {
	debug := ""
	if d, ok := m.App["debug"].(bool); ok && d {
		debug = "（debug）"
	}
	lines := []string{
		"报告 " + stored.ReportID,
		"创建 " + m.CreatedAt + "（起因 " + m.Reason + "）",
		fmt.Sprintf("应用 %v / 协议 %v / 平台 %v%s", m.App["version"], m.App["protocol"], m.App["platform"], debug),
		"目录 " + dir,
		fmt.Sprintf("总计 %d 字节，%d 个分区", stored.Bytes, len(stored.Sections)),
		"",
		"分区：",
	}
	for _, sec := range stored.Sections {
		line := fmt.Sprintf("  - %s：%d 字节", sec.Name, sec.Bytes)
		found := false
		for _, d := range m.Sections {
			if d.Name != sec.Name {
				continue
			}
			found = true
			line += fmt.Sprintf(" / %d 片 / %s", d.Chunks, d.Encoding)
			if d.Lines != nil {
				line += fmt.Sprintf(" / %d 行", *d.Lines)
			}
		}
		if !found {
			line += "（宿主补进）"
		}
		lines = append(lines, line)
	}
	if len(m.State) > 0 {
		keys := make([]string, 0, len(m.State))
		for k := range m.State {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		lines = append(lines, "", "状态快照键："+strings.Join(keys, ", "))
	}
	if len(m.Redactions) > 0 {
		lines = append(lines, "脱敏："+strings.Join(m.Redactions, ", "))
	}
	if m.Truncated != nil && *m.Truncated {
		lines = append(lines, "注意：按预算裁剪过，日志不完整。")
	}
	return strings.Join(lines, "\n") + "\n"
}
