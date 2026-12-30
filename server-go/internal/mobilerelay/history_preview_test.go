package mobilerelay

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

// TestHistoryPreviewWire reads the synthetic pages exported by
// mobileThreadHistory.performance.test.ts. Measure the same decrypted hchunk
// payload as the phone's wireBytes, not a second implementation of gzip.
func TestHistoryPreviewWire(t *testing.T) {
	dir := os.Getenv("ALMA_HISTORY_BENCHMARK_DIR")
	if dir == "" {
		t.Skip("set ALMA_HISTORY_BENCHMARK_DIR to the synthetic mobile history export")
	}
	for _, name := range []string{"history-v1.json", "history-preview.json", "history-shaped.json"} {
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
				_, _ = w.Write(raw)
			}))
			t.Cleanup(srv.Close)
			relay := newMockRelay(t)
			c := startClient(t, ClientConfig{
				ServerURL: relay.srv.URL, ConnectCode: "benchmark", E2E: true, LocalAddr: strings.TrimPrefix(srv.URL, "http://"),
			}, fastTiming)
			agent := relay.accept(t)
			agent.register(t, 2)
			waitState(t, c, "connected")
			phone := openPhone(t, agent, "tun", "benchmark")
			h := jsonx.NewObject()
			h.Set(GzipRequestHeader, "1")
			phone.s.SendFrame(frameOf("t", "hreq", "id", "1", "method", "GET", "path", "/api/threads/benchmark-567", "headers", h))
			response := phone.next(t, "hres")
			headers, _ := jsonx.AsObject(response.Val("headers"))
			n, err := strconv.Atoi(headerString(headers, "content-length"))
			if err != nil || n <= 0 || headerString(headers, "content-encoding") != "gzip" || response.Val("status") != 200.0 {
				t.Fatal("missing gzip response or invalid content length")
			}
			var body []byte
			for len(body) < n {
				chunk := phone.next(t, "hchunk").Val("b").([]byte)
				body = append(body, chunk...)
				phone.s.SendFrame(frameOf("t", "hrack", "n", float64(len(chunk))))
			}
			phone.next(t, "hend")
			reader, err := gzip.NewReader(bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			decoded, err := io.ReadAll(reader)
			reader.Close()
			if err != nil || !bytes.Equal(decoded, raw) || len(body) != n {
				t.Fatal("history did not survive the encrypted relay round trip")
			}
			t.Logf("wireBytes=%d decodedBytes=%d", len(body), len(decoded))
			if err := os.WriteFile(filepath.Join(dir, name+".gz"), body, 0600); err != nil {
				t.Fatal(err)
			}
			if name == "history-shaped.json" && (len(body) < 91000 || len(body) > 100000 || len(decoded) != 345189) {
				t.Errorf("expected approximately 95 KB of compressed history")
			}
			if name == "history-preview.json" && len(body) >= 100000 {
				t.Errorf("mobile history preview exceeds transport budget")
			}
		})
	}
}
