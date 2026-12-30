package diagreport

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/router"
)

// The plan's performance criteria, measured on the real routes: what a
// chunk costs the server, how long a report takes, and that the server's
// memory does not follow the report's size. The timings are printed for a
// person, since they belong to the machine; the memory shape is asserted,
// since it belongs to the code: a chunk is one write and commit streams.
//
//	go test ./internal/diagreport -run TestPerf -v

// perfInFlight is how many chunks the phone has on the wire at once.
const perfInFlight = 3

// perfLine is a log line like the phone's.
const perfLine = `{"v":2,"seq":%d,"at":"2026-11-14T09:00:00.000Z","mono":%d,"side":"app","level":"info","code":"perf.filler","scope":"diagreport.test","data":{"pad":"%s"}}` + "\n"

// perfChunk is size bytes of log lines.
func perfChunk(seq, size int) []byte {
	var b bytes.Buffer
	for i := 0; ; i++ {
		line := fmt.Sprintf(perfLine, seq*1000+i, i, strings.Repeat("x", 32))
		if b.Len()+len(line) > size {
			break
		}
		b.WriteString(line)
	}
	if rest := size - b.Len(); rest > 0 {
		// Whitespace before the last newline lands the chunk on its size.
		b.Truncate(b.Len() - 1)
		b.Write(bytes.Repeat([]byte(" "), rest))
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// chunkSizes splits total bytes the way the packager does: full chunks and
// a last short one.
func chunkSizes(total int) []int {
	sizes := make([]int, 0, total/MaxChunkBytes+1)
	for left := total; left > 0; left -= min(left, MaxChunkBytes) {
		sizes = append(sizes, min(left, MaxChunkBytes))
	}
	return sizes
}

// perfReport is a one-section report of chunks of the given sizes. A
// chunk's text is made when it is sent: the process whose memory is read is
// also the phone's, and its own data must not be a live 8 MiB there.
type perfReport struct {
	manifest map[string]any
	sizes    []int
	shas     []string
}

func newPerfReport(key string, sizes ...int) *perfReport {
	hash := sha256.New()
	total := 0
	shas := make([]string, len(sizes))
	for i, size := range sizes {
		data := perfChunk(i, size)
		hash.Write(data)
		shas[i] = shaBytes(data)
		total += size
	}
	return &perfReport{sizes: sizes, shas: shas, manifest: map[string]any{
		"schema": Schema, "idempotency_key": key, "created_at": "2026-11-14T09:00:00.000Z", "reason": "manual",
		"sections": []any{map[string]any{"name": "app.log", "encoding": "utf8", "bytes": total,
			"sha256": hex.EncodeToString(hash.Sum(nil)), "chunks": len(sizes)}},
		"app": map[string]any{"version": "0.6.5+60", "protocol": "1.15", "platform": "android", "debug": false},
	}}
}

// chunk is request i of the report.
func (p *perfReport) chunk(i int, id string) map[string]any {
	return map[string]any{"phase": "chunk", "report_id": id, "section": "app.log",
		"index": i, "sha256": p.shas[i], "text": string(perfChunk(i, p.sizes[i]))}
}

// memory is one reading of the server's footprint.
type memory struct {
	heap uint64 // live and dead bytes the Go heap holds
	sys  uint64 // bytes the runtime obtained from the OS
	rss  uint64 // the resident set (Windows; 0 elsewhere)
}

func readMemory() memory {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return memory{heap: m.HeapAlloc, sys: m.Sys, rss: workingSet()}
}

// footprint is the server's memory against where it started. The server's
// goroutines observe too, so a batch's transient peak is not missed between
// batches.
type footprint struct {
	mu        sync.Mutex
	base, top memory
}

func newFootprint() *footprint {
	f := &footprint{}
	f.Reset()
	return f
}

// Reset takes a fresh base after a collection.
func (f *footprint) Reset() {
	runtime.GC()
	now := readMemory()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.base = now
	f.top = now
}

func (f *footprint) Observe() {
	now := readMemory()
	f.mu.Lock()
	defer f.mu.Unlock()
	f.top = memory{heap: max(f.top.heap, now.heap), sys: max(f.top.sys, now.sys), rss: max(f.top.rss, now.rss)}
}

// Grew is how far above the base the highest reading went.
func (f *footprint) Grew() memory {
	f.mu.Lock()
	defer f.mu.Unlock()
	return memory{heap: f.top.heap - f.base.heap, sys: f.top.sys - f.base.sys, rss: f.top.rss - f.base.rss}
}

// Retained is what is still held once the garbage is collected.
func (f *footprint) Retained() memory {
	runtime.GC()
	now := readMemory()
	f.mu.Lock()
	defer f.mu.Unlock()
	return memory{heap: saturate(now.heap, f.base.heap), sys: saturate(now.sys, f.base.sys), rss: saturate(now.rss, f.base.rss)}
}

func saturate(a, b uint64) uint64 { return max(a, b) - b }

// perfServer dispatches the way the server does (the body, then the
// route's handler) and keeps how long each request spent inside it.
type perfServer struct {
	reg  *router.Registry
	foot *footprint

	mu    sync.Mutex
	spent []time.Duration
}

func (p *perfServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rt := p.reg.Lookup(r)
	if rt == nil {
		http.NotFound(w, r)
		return
	}
	start := time.Now()
	body, over, err := httpx.ReadBody(r, httpx.BodyLimit)
	if err == nil {
		err = rt.Handler(w, r, body, over)
	}
	p.mu.Lock()
	p.spent = append(p.spent, time.Since(start))
	p.mu.Unlock()
	p.foot.Observe()
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
	}
}

// take hands out the handler times since the last take.
func (p *perfServer) take() []time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.spent
	p.spent = nil
	return out
}

// perfPhone is the phone's uploader as HTTP: begin, the chunks so many at
// a time, commit.
type perfPhone struct {
	t      *testing.T
	client *http.Client
	url    string

	mu   sync.Mutex
	seen []time.Duration // each chunk as the phone saw it, loopback included
}

func (p *perfPhone) post(body map[string]any) (map[string]any, error) {
	data, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequest(http.MethodPost, p.url, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(testPhone, "1")
	req.Header.Set(testPairing, pairingA)
	start := time.Now()
	res, err := p.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, err
	}
	if body["phase"] == "chunk" {
		p.mu.Lock()
		p.seen = append(p.seen, time.Since(start))
		p.mu.Unlock()
	}
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: HTTP %d: %s", body["phase"], res.StatusCode, answer)
	}
	var out map[string]any
	return out, json.Unmarshal(answer, &out)
}

// upload is AlmaLogUploader's shape and returns the report's id and how
// long the whole upload took.
func (p *perfPhone) upload(rep *perfReport, inFlight int) (string, time.Duration) {
	p.t.Helper()
	start := time.Now()
	begun, err := p.post(map[string]any{"phase": "begin", "manifest": rep.manifest})
	if err != nil {
		p.t.Fatal(err)
	}
	id, _ := begun["report_id"].(string)
	if id == "" {
		p.t.Fatalf("begin answered %v", begun)
	}
	for at := 0; at < len(rep.sizes); at += inFlight {
		end := min(at+inFlight, len(rep.sizes))
		batch := make([]map[string]any, 0, end-at)
		for i := at; i < end; i++ {
			batch = append(batch, rep.chunk(i, id))
		}
		errs := make([]error, len(batch))
		var wg sync.WaitGroup
		for i := range batch {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, errs[i] = p.post(batch[i])
			}()
		}
		wg.Wait()
		if err := errors.Join(errs...); err != nil {
			p.t.Fatal(err)
		}
	}
	if _, err := p.post(map[string]any{"phase": "commit", "report_id": id}); err != nil {
		p.t.Fatal(err)
	}
	return id, time.Since(start)
}

func (p *perfPhone) take() []time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := p.seen
	p.seen = nil
	return out
}

// percentile of samples, nearest-rank.
func percentile(samples []time.Duration, p float64) time.Duration {
	if len(samples) == 0 {
		return 0
	}
	sorted := slices.Clone(samples)
	slices.Sort(sorted)
	i := int(math.Ceil(p/100*float64(len(sorted)))) - 1
	return sorted[max(0, min(i, len(sorted)-1))].Round(time.Microsecond)
}

func mebi(n uint64) string { return fmt.Sprintf("%.2f MiB", float64(n)/(1<<20)) }

func round(d time.Duration) time.Duration { return d.Round(time.Microsecond) }

// handlerTimes is what the server spent on one report's requests: its
// chunks and its commit (begin is the first request and commit the last).
type handlerTimes struct {
	chunks []time.Duration
	commit time.Duration
}

func (p *perfServer) times() handlerTimes {
	spent := p.take()
	return handlerTimes{chunks: spent[1 : len(spent)-1], commit: spent[len(spent)-1]}
}

func TestPerfReport(t *testing.T) {
	// How far the heap may grow before a collection is the machine's
	// setting; the test fixes it, so the reading is about the code.
	prev := debug.SetGCPercent(100)
	t.Cleanup(func() { debug.SetGCPercent(prev) })

	dir := t.TempDir()
	reg := newReg(t, dir, "")
	foot := newFootprint()
	server := &perfServer{reg: reg, foot: foot}
	srv := httptest.NewServer(server)
	t.Cleanup(srv.Close)
	phone := &perfPhone{t: t, client: srv.Client(), url: srv.URL + reportPath}

	const two, eight = 2 << 20, 8 << 20
	// What one chunk costs the server: one at a time, so that the numbers
	// are per chunk and not per batch. Twice: a process's first report also
	// pays for the paths it first walks, and so does the user's first one.
	for _, run := range []string{"first", "second"} {
		_, took := phone.upload(newPerfReport("perf-seq-"+run, chunkSizes(two)...), 1)
		srv, seen := server.times(), phone.take()
		t.Logf("2 MiB, %d chunks one at a time (%s report): begin→commit %v, commit %v",
			len(srv.chunks), run, round(took), round(srv.commit))
		t.Logf("  a chunk in the server: p50 %v, p95 %v, max %v; as the phone sees it over loopback: p50 %v, max %v",
			percentile(srv.chunks, 50), percentile(srv.chunks, 95), percentile(srv.chunks, 100),
			percentile(seen, 50), percentile(seen, 100))
	}
	for _, run := range []string{"first", "second"} {
		_, took := phone.upload(newPerfReport("perf-batched-"+run, chunkSizes(two)...), perfInFlight)
		srv := server.times()
		t.Logf("2 MiB, %d chunks with %d in flight, the phone's way (%s report): begin→commit %v; a chunk in the server p50 %v, p99 %v, max %v",
			len(srv.chunks), perfInFlight, run, round(took),
			percentile(srv.chunks, 50), percentile(srv.chunks, 99), percentile(srv.chunks, 100))
	}

	// The memory during the largest report a phone may send.
	big := newPerfReport("perf-8mib", chunkSizes(eight)...)
	foot.Reset()
	id, took := phone.upload(big, perfInFlight)
	srv8 := server.times()
	if info, err := os.Stat(filepath.Join(ReportDir(dir), id, "app.log.jsonl")); err != nil || info.Size() != eight {
		t.Fatalf("what landed is not the 8 MiB sent: %v, %v", info, err)
	}
	grew, kept := foot.Grew(), foot.Retained()
	t.Logf("8 MiB, %d chunks with %d in flight: begin→commit %v; a chunk in the server p50 %v, p99 %v, max %v",
		len(srv8.chunks), perfInFlight, round(took),
		percentile(srv8.chunks, 50), percentile(srv8.chunks, 99), percentile(srv8.chunks, 100))
	t.Logf("  the server above where it started: Go heap %s, runtime %s, resident set %s (the plan's limit: 8 MiB); kept after a collection: %s",
		mebi(grew.heap), mebi(grew.sys), residentSet(grew.rss), mebi(kept.heap))
	if grew.heap >= eight {
		t.Fatalf("the server's heap grew by %s during one 8 MiB report: it is holding the report instead of streaming it", mebi(grew.heap))
	}
}

func residentSet(n uint64) string {
	if n == 0 {
		return "not read on this platform"
	}
	return mebi(n)
}
