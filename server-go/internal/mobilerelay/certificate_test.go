package mobilerelay

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/yetone/alma/server-go/internal/providers"
	"github.com/yetone/alma/server-go/internal/routetest"
)

func TestRelayCertificateRequiresLocalConsent(t *testing.T) {
	reg, f := setup(t, "{}")
	body := []byte(`{"serverUrl":"https://relay.test","relayCertSha256":"` + strings.Repeat("ab", 32) + `"}`)
	for _, path := range []string{"certificate", "certificate/revoke", "enable"} {
		for _, tunneled := range []bool{true, false} {
			req := httptest.NewRequest("POST", "/api/mobile-relay/"+path, nil)
			req.Header.Set("Content-Type", "application/json")
			if tunneled {
				markPhone(req.Header, true)
			} else {
				req.Header.Set("X-Alma-Device", "phone")
			}
			w := httptest.NewRecorder()
			if err := reg.Lookup(req).Handler(w, req, body, false); err != nil || w.Code != http.StatusForbidden {
				t.Fatalf("%s from phone: %v (%d)", path, err, w.Code)
			}
		}
	}
	if stored(t, f) != "{}" || f.syncs != 0 {
		t.Fatal("phone request changed trust")
	}
}

func TestRelayCertificatePreview(t *testing.T) {
	var requests atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
	}))
	defer srv.Close()
	reg, f := setup(t, "{}")
	api := "/api/mobile-relay/certificate"
	info := routetest.Obj(t, reg, "POST", api, fmt.Sprintf(`{"serverUrl":%q}`, srv.URL), 200)
	sum := sha256.Sum256(srv.Certificate().Raw)
	if info.Val("sha256") != hex.EncodeToString(sum[:]) || info.Val("trusted") != false ||
		info.Val("serverUrl") != srv.URL || !info.Has("expiresAt") || !info.Has("issuer") {
		t.Fatalf("unexpected certificate: %s", info)
	}
	if requests.Load() != 0 || stored(t, f) != "{}" || f.syncs != 0 {
		t.Fatal("preview sent HTTP traffic or changed settings")
	}
	for _, raw := range []string{"http://localhost", "https://", "https://relay.alma.now:443/x", "https://u:p@host", "https://host?a=b", "https://host/#abc", "https://host:77777"} {
		routetest.Want(t, reg, "POST", api, fmt.Sprintf(`{"serverUrl":%q}`, raw), 400)
	}
}

func TestRelayCertificateConsent(t *testing.T) {
	reg, f := setup(t, `{"mobileRelay":{"enabled":true,"serverUrl":"https://one.test","registrationKey":"old","connectCode":"pair","e2eEncryption":true}}`)
	enable := "/api/mobile-relay/enable"
	revoke := "/api/mobile-relay/certificate/revoke"
	pin := strings.Repeat("ab", 32)
	initial := stored(t, f)
	for _, bad := range []string{
		`{"serverUrl":"https://two.test","relayCertSha256":"bad"}`,
		`{"serverUrl":"https://two.test","relayCertSha256":false}`,
		`{"serverUrl":"https://two.test","relayCertSha256":null}`,
		`{"serverUrl":"https://relay.alma.now","relayCertSha256":"` + pin + `"}`,
		`{"serverUrl":"http://two.test","relayCertSha256":"` + pin + `"}`,
		`{"serverUrl":"https://two.test","relayCertSha256":"` + pin + `","e2eEncryption":false}`,
	} {
		routetest.Want(t, reg, "POST", enable, bad, 400)
		if stored(t, f) != initial {
			t.Fatal("invalid trust request mutated settings")
		}
	}
	urlBody := `{"serverUrl":"https://two.test:8443","relayCertSha256":"` + pin + `"}`
	res := routetest.Obj(t, reg, "POST", enable, urlBody, 200)
	if res.Val("hasToken") != false || res.Val("relayCertSha256") != pin {
		t.Fatal("old credential leaked or missing pin")
	}
	routetest.Want(t, reg, "POST", enable, strings.Replace(urlBody, pin, "", 1), 400)
	parsed, err := url.Parse(res.Val("pairingLink").(string))
	if err != nil || parsed.Query().Get("relayCertSha256") != pin || parsed.Query().Get("e2e") != "1" {
		t.Fatal("missing QR trust info")
	}
	routetest.Want(t, reg, "POST", "/api/mobile-relay/token", `{"relayToken":"new"}`, 200)
	again := routetest.Obj(t, reg, "POST", enable, `{"serverUrl":"https://two.test:8443/"}`, 200)
	if again.Val("hasToken") != true || again.Val("relayCertSha256") != pin {
		t.Fatal("same relay lost its pin or key")
	}
	routetest.Want(t, reg, "POST", "/api/mobile-relay/e2e", `{"enabled":false}`, 400)
	st := parseObj(t, stored(t, f))
	cfg, syncPin := SyncConfig(st, "pc", "", syncNow)
	if cfg.Val("relayCertSha256") != pin {
		t.Fatal("pin lost on restart")
	}
	routetest.Want(t, reg, "POST", revoke, strings.Replace(urlBody, ":8443", ":8444", 1), 409)
	routetest.Want(t, reg, "POST", revoke, strings.Replace(urlBody, pin, strings.Repeat("11", 32), 1), 409)
	routetest.Want(t, reg, "POST", "/api/mobile-relay/disable", "", 200)
	clean := routetest.Obj(t, reg, "POST", revoke, urlBody, 200)
	if clean.Val("enabled") != false || clean.Has("relayCertSha256") || clean.Val("hasToken") != true {
		t.Fatal("revoke altered state or failed")
	}
	routetest.Want(t, reg, "POST", enable, `{"serverUrl":"https://two.test:8443"}`, 200)
	cfg, syncNormal := SyncConfig(parseObj(t, stored(t, f)), "pc", "", syncNow)
	if cfg.Has("relayCertSha256") || syncNormal == syncPin {
		t.Fatal("revoking pin must restart the client")
	}
	routetest.Want(t, reg, "POST", enable, urlBody, 200)
	switched := routetest.Obj(t, reg, "POST", enable, `{"serverUrl":"https://two.test:9443"}`, 200)
	if switched.Has("relayCertSha256") || switched.Val("hasToken") != false || strings.Contains(stored(t, f), pin) {
		t.Fatal("port change carried over trust or key")
	}
}

func TestRelayCertificateRuntime(t *testing.T) {
	mock := newMockRelay(t)
	tlsRelay := httptest.NewTLSServer(mock.srv.Config.Handler)
	defer tlsRelay.Close()
	digest := sha256.Sum256(tlsRelay.Certificate().Raw)
	pin := hex.EncodeToString(digest[:])
	rt := NewRuntime(RuntimeConfig{timing: &fastTiming, RelayHTTP: func() *http.Client { return providers.GlobalClient(nil) }})
	defer rt.Close()
	cfg := parseObj(t, fmt.Sprintf(`{"serverUrl":%q,"connectCode":"test-only","e2eEncryption":true,"registrationKey":"test-key"}`, tlsRelay.URL))
	rt.Apply(cfg)
	initial := rt.Main()
	if s := waitState(t, initial, "error"); s.LastError == nil || !strings.HasPrefix(*s.LastError, "Relay certificate") {
		t.Fatalf("missing TLS error: %+v", s)
	}
	cfg.Set("relayCertSha256", strings.Repeat("0", 64))
	rt.Apply(cfg)
	if rt.Main() == initial {
		t.Fatal("new pin did not restart relay")
	}
	waitState(t, rt.Main(), "error")
	if mock.dials.Load() != 0 {
		t.Fatal("sent a request before trust")
	}
	cfg.Set("relayCertSha256", pin)
	rt.Apply(cfg)
	agent := mock.accept(t)
	if agent.register(t, 3).Val("key") != "test-key" {
		t.Fatal("missing registration")
	}
	waitState(t, rt.Main(), "connected")
	cfg.Delete("relayCertSha256")
	rt.Apply(cfg)
	waitState(t, rt.Main(), "error")
	if mock.dials.Load() != 1 {
		t.Fatal("revoked pin still accepted")
	}
}

func TestRelayCertificateProbe(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"ok":true}`) }))
	defer srv.Close()
	rt := NewRuntime(RuntimeConfig{})
	defer rt.Close()
	reg, _ := setupWith(t, "{}", func(s *Service) { s.Relay = rt })
	sum := sha256.Sum256(srv.Certificate().Raw)
	routetest.Want(t, reg, "POST", "/api/mobile-relay/enable", fmt.Sprintf(`{"serverUrl":%q,"relayCertSha256":"%x"}`, srv.URL, sum), 200)
	res := routetest.Obj(t, reg, "POST", "/api/mobile-relay/probe", "", 200)
	if !strings.Contains(res.String(), `"ok":true`) {
		t.Fatalf("pinned health check: %s", res)
	}
	if probeHealthz(context.Background(), nil, srv.URL).Val("ok") == true {
		t.Fatal("leaked trust to default client")
	}
}
