package server

import (
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"github.com/yetone/alma/server-go/internal/mobilerelay"
	"github.com/yetone/alma/server-go/internal/nodebridge"
	"github.com/yetone/alma/server-go/internal/proxy"
)

// mobileHealth advertises the paired submission protocol even when the
// settings panel was never opened. Each write still checks the actual owner.
func (s *Server) mobileHealth(w http.ResponseWriter, r *http.Request, body []byte, hasBody bool) error {
	if s.Secret != "" && mobilerelay.FromPhone(r, s.Secret) && mobilerelay.PairingOf(r) != "" {
		w.Header().Set("X-Alma-Turn-Submit", "1")
	}
	return s.Health.Get(w, r, body, hasBody)
}

// proxyLiveDeliveryThread extracts threadID from a POST to
// /api/threads/:threadId/send-voice or /api/threads/:threadId/send-document
// (matching Express's case-insensitive paths and optional trailing slash).
func proxyLiveDeliveryThread(r *http.Request) string {
	if r == nil || r.Method != http.MethodPost {
		return ""
	}
	p := r.URL.EscapedPath()
	if len(p) > 1 {
		p = strings.TrimSuffix(p, "/")
	}
	segs := strings.Split(strings.TrimPrefix(p, "/"), "/")
	if len(segs) != 4 || !strings.EqualFold(segs[0], "api") || !strings.EqualFold(segs[1], "threads") || segs[2] == "" {
		return ""
	}
	if !strings.EqualFold(segs[3], "send-voice") && !strings.EqualFold(segs[3], "send-document") {
		return ""
	}
	tid, err := url.PathUnescape(segs[2])
	if err != nil || tid == "" {
		return ""
	}
	return tid
}

var agentControlRoute = regexp.MustCompile(`^/api/threads/[^/]+/(agent-settings(/reconcile|/operations/[A-Za-z0-9._:-]+)?|operations(/[a-fA-F0-9-]+)?|submissions(/[A-Za-z0-9._:-]+(/resume|/resume-credential)?)?)$`)

// proxyLiveDeliveryHeaders attaches the trusted bridge secret and the live
// Node-less Go turn's assistant message storage ID when a thread delivery
// request (e.g. on-device TTS send-voice or a relative path) defers to Node.
func (s *Server) proxyLiveDeliveryHeaders(r *http.Request) http.Header {
	if s == nil || s.Secret == "" || r == nil {
		return nil
	}
	// Only a verified tunnel may provide receipt ownership. The reverse
	// proxy strips any client-supplied bridge secret before this point.
	if agentControlRoute.MatchString(r.URL.Path) && mobilerelay.FromPhone(r, s.Secret) && mobilerelay.PairingOf(r) != "" {
		return http.Header{nodebridge.SecretHeader: {s.Secret}}
	}
	if s.turns == nil {
		return nil
	}
	threadID := proxyLiveDeliveryThread(r)
	if threadID == "" {
		return nil
	}
	storage, ok := s.turns.NodeLessTurn(threadID)
	if !ok || storage == "" {
		return nil
	}
	s.turns.AwaitLiveRow(r.Context(), threadID, storage)
	return http.Header{
		nodebridge.SecretHeader: {s.Secret},
		proxy.LiveMessageHeader: {storage},
	}
}
