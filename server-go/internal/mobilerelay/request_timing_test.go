package mobilerelay

import (
	"strings"
	"testing"
	"time"
)

// Timings accept only whitelisted resources and opaque IDs; no path or query may escape.
func TestMobileRequestTiming(t *testing.T) {
	for _, tc := range []struct{ path, want string }{
		{"/api/threads/private/context-usage?model=hidden", "context-usage"},
		{"/api/threads/private/agent-settings", "agent-settings"},
		{"/api/threads/private/compact", "compact"},
		{"/api/threads/private/operations", "operations"},
		{"/api/threads/private/operations/hidden", "operation-status"},
		{"/api/threads/private?view=mobile-v1", "history"},
		{"/api/threads?fields=list", "directory-threads"},
		{"/api/handoff/user-questions", "questions"},
	} {
		line := requestTiming("test_trace-1", tc.path, 200, 890*time.Millisecond, 900*time.Millisecond)
		if !strings.Contains(line, "test_trace-1") || !strings.Contains(line, tc.want) || strings.Contains(line, "private") || strings.Contains(line, "hidden") {
			t.Fatal(line)
		}
	}
	for _, trace := range []string{"bad\nvalue", "", strings.Repeat("x", 73)} {
		if requestTiming(trace, "/api/models", 200, 0, time.Second) != "" {
			t.Fatal("invalid trace")
		}
	}
	if requestTiming("ok", "/api/private", 200, 0, time.Second) != "" {
		t.Fatal("unknown route")
	}
}
