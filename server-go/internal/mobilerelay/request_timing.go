package mobilerelay

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

var mobileTrace = regexp.MustCompile("^[a-zA-Z0-9_-]{1,72}$")

// requestTiming never logs the raw route, request body, session ID or query.
// The two durations use the same monotonic clock as the local HTTP round trip.
func requestTiming(trace, path string, status int, headers, elapsed time.Duration) string {
	if !mobileTrace.MatchString(trace) {
		return ""
	}
	base, _, _ := strings.Cut(path, "?")
	resource := ""
	switch base {
	case "/api/threads":
		resource = "directory-threads"
	case "/api/workspaces", "/api/models", "/api/agent-catalog":
		resource = strings.TrimPrefix(base, "/api/")
	case HandoffQuestionPath:
		resource = "questions"
	case HandoffApprovalPath:
		resource = "approvals"
	default:
		if !strings.HasPrefix(base, "/api/threads/") {
			return ""
		}
		_, suffix, _ := strings.Cut(strings.TrimPrefix(base, "/api/threads/"), "/")
		switch suffix {
		case "":
			resource = "history"
		case "agent-settings", "context-usage", "subagent-runs", "compact", "operations":
			resource = suffix
		case "agent-settings/reconcile":
			resource = "reconcile"
		default:
			if !strings.HasPrefix(suffix, "operations/") {
				return ""
			}
			resource = "operation-status"
		}
	}
	return fmt.Sprintf("mobile rpc trace=%s resource=%s status=%d headersMs=%d totalMs=%d", trace, resource, status, headers.Milliseconds(), elapsed.Milliseconds())
}

// Save slow or failed requests and settings confirmations in the existing diagnostic window.
func (m *trafficMeter) timing(trace, path string, status int, start time.Time, headers time.Duration) {
	elapsed := time.Since(start)
	if m == nil || m.log == nil || (elapsed < 100*time.Millisecond && status >= 200 && status < 400 && !strings.Contains(path, "/agent-settings") &&
		!strings.HasSuffix(path, "/compact") && !strings.HasSuffix(path, "/operations")) {
		return
	}
	if line := requestTiming(trace, path, status, headers, elapsed); line != "" {
		m.log("log", line)
	}
}
