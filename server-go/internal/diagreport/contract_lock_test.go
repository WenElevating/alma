package diagreport

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// The contract this package answers lives in the mobile gateway's protocol
// (mobile-gateway/protocol/src/log.ts, wire minor 15). This test reads that
// file and fails when one side's constants move without the other's: a
// report must be judged the same whichever way the phone is paired.

// protocolDir is the vendored gateway's protocol, from this package.
func protocolDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join("..", "..", "..", "mobile-gateway", "protocol", "src")
	if _, err := os.Stat(filepath.Join(dir, "log.ts")); err != nil {
		t.Skipf("the gateway protocol is not checked out here: %v", err)
	}
	return dir
}

// tsInt evaluates "export const NAME = <integers joined by * |>;".
func tsInt(t *testing.T, source, name string) int64 {
	t.Helper()
	re := regexp.MustCompile(`(?m)^\s*(?:export )?const ` + regexp.QuoteMeta(name) + ` = ([^;]+);`)
	m := re.FindStringSubmatch(source)
	if m == nil {
		t.Fatalf("%s not found", name)
	}
	var n int64 = 1
	for _, factor := range strings.Split(m[1], "*") {
		v, err := strconv.ParseInt(strings.TrimSpace(factor), 10, 64)
		if err != nil {
			t.Fatalf("%s = %q: %v", name, m[1], err)
		}
		n *= v
	}
	return n
}

// tsRegex is a /.../ literal's source.
func tsRegex(t *testing.T, source, name string) string {
	t.Helper()
	re := regexp.MustCompile(`(?m)^\s*(?:export )?const ` + regexp.QuoteMeta(name) + ` = /(.+?)/;`)
	m := re.FindStringSubmatch(source)
	if m == nil {
		t.Fatalf("%s not found", name)
	}
	return m[1]
}

// tsStrings is the string literal list of a const.
func tsStrings(t *testing.T, source, name string) []string {
	t.Helper()
	re := regexp.MustCompile(`(?m)^\s*(?:export )?const ` + regexp.QuoteMeta(name) + ` = \[([^\]]*)\]`)
	m := re.FindStringSubmatch(source)
	if m == nil {
		t.Fatalf("%s not found", name)
	}
	var out []string
	for _, s := range regexp.MustCompile(`'([^']*)'`).FindAllStringSubmatch(m[1], -1) {
		out = append(out, s[1])
	}
	return out
}

func TestContractLocksWithTheGatewayProtocol(t *testing.T) {
	dir := protocolDir(t)
	read := func(file string) string {
		data, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	logTS, validationTS := read("log.ts"), read("validation.ts")

	for _, c := range []struct {
		name string
		ts   int64
		go_  int64
	}{
		{"LOG_REPORT_SCHEMA", tsInt(t, logTS, "LOG_REPORT_SCHEMA"), Schema},
		{"LOG_REPORT_MAX_CHUNK_BYTES", tsInt(t, logTS, "LOG_REPORT_MAX_CHUNK_BYTES"), MaxChunkBytes},
		{"LOG_REPORT_MAX_BYTES", tsInt(t, logTS, "LOG_REPORT_MAX_BYTES"), MaxBytes},
		{"LOG_REPORT_MAX_CHUNKS", tsInt(t, logTS, "LOG_REPORT_MAX_CHUNKS"), MaxChunks},
		{"LOG_REPORT_MAX_SECTIONS", tsInt(t, logTS, "LOG_REPORT_MAX_SECTIONS"), MaxSections},
		{"LOG_REPORT_KEEP", tsInt(t, logTS, "LOG_REPORT_KEEP"), Keep},
		{"LOG_REPORT_MAX_TOTAL_BYTES", tsInt(t, logTS, "LOG_REPORT_MAX_TOTAL_BYTES"), MaxTotalBytes},
		{"MAX_CONTROL_BYTES", tsInt(t, validationTS, "MAX_CONTROL_BYTES"), MaxControlBytes},
	} {
		if c.ts != c.go_ {
			t.Errorf("%s: the protocol says %d, this package says %d", c.name, c.ts, c.go_)
		}
	}
	for _, c := range []struct {
		name string
		ts   string
		go_  string
	}{
		{"LOG_REPORT_SECTION_NAME", tsRegex(t, logTS, "LOG_REPORT_SECTION_NAME"), sectionNameRe.String()},
		{"LOG_REPORT_IDEMPOTENCY", tsRegex(t, logTS, "LOG_REPORT_IDEMPOTENCY"), idempotencyRe.String()},
	} {
		if c.ts != c.go_ {
			t.Errorf("%s: the protocol says /%s/, this package says /%s/", c.name, c.ts, c.go_)
		}
	}
	for _, reason := range tsStrings(t, logTS, "LOG_REPORT_REASONS") {
		if !reasons[reason] {
			t.Errorf("reason %q is in the protocol, not here", reason)
		}
	}
	if got := tsStrings(t, logTS, "LOG_REPORT_REASONS"); len(got) != len(reasons) {
		t.Errorf("reasons: protocol %v, here %v", got, reasons)
	}
	for _, encoding := range tsStrings(t, logTS, "LOG_REPORT_ENCODINGS") {
		if !encodings[encoding] {
			t.Errorf("encoding %q is in the protocol, not here", encoding)
		}
	}
	if got := tsStrings(t, logTS, "LOG_REPORT_ENCODINGS"); len(got) != len(encodings) {
		t.Errorf("encodings: protocol %v, here %v", got, encodings)
	}
	// The server's own limits of the gateway's store, which ours mirrors.
	storeTS := read(filepath.Join("..", "..", "src", "integrations", "fs", "report-store.ts"))
	for _, c := range []struct {
		name string
		ts   int64
		go_  int64
	}{
		{"MAX_ACTIVE_PER_DEVICE", tsInt(t, storeTS, "MAX_ACTIVE_PER_DEVICE"), MaxActivePerDevice},
		{"MAX_ACTIVE_BYTES", tsInt(t, storeTS, "MAX_ACTIVE_BYTES"), MaxActiveBytes},
		{"ACTIVE_TTL_MS", tsInt(t, storeTS, "ACTIVE_TTL_MS"), int64(ActiveTTL / 1e6)},
	} {
		if c.ts != c.go_ {
			t.Errorf("%s: the gateway's store says %d, this package says %d", c.name, c.ts, c.go_)
		}
	}
}
