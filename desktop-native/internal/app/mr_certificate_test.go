package app

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	certTestURL = "https://192.0.2.1:8443"
	certTestPin = "0123456789abcdef0123456789abcdefabcdef0123456789abcdef0123456789"
)

func TestMobileRelayCertificateReview(t *testing.T) {
	for _, setup := range []bool{false, true} {
		name := "configured"
		if setup {
			name = "new address"
		}
		t.Run(name, func(t *testing.T) {
			restore, exists := sAdvOpen["mobileRelay"]
			sAdvOpen["mobileRelay"] = setup
			t.Cleanup(func() {
				if exists {
					sAdvOpen["mobileRelay"] = restore
				} else {
					delete(sAdvOpen, "mobileRelay")
				}
			})
			current, pin := certTestURL, ""
			if setup {
				current = mobileRelayDefaultURL
			}
			type request struct {
				action string
				body   map[string]any
			}
			var mu sync.Mutex
			var calls []request
			sh := newSettingsHarnessWith(t, "mobileRelay", 2200, func(w http.ResponseWriter, r *http.Request) bool {
				action, found := strings.CutPrefix(r.URL.Path, "/api/mobile-relay/")
				if !found {
					return false
				}
				mu.Lock()
				defer mu.Unlock()
				w.Header().Set("Content-Type", "application/json")
				if action == "status" {
					_ = json.NewEncoder(w).Encode(map[string]any{"enabled": false, "serverUrl": current, "hasToken": true, "relayCertSha256": pin})
					return true
				}
				if r.Method != http.MethodPost {
					return false
				}
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				calls = append(calls, request{action, body})
				switch action {
				case "certificate":
					_ = json.NewEncoder(w).Encode(map[string]any{"serverUrl": certTestURL, "sha256": certTestPin, "issuer": "CN=Test CA", "expiresAt": "2036-05-04T02:00:00Z", "trusted": false})
				case "enable":
					current, pin = certTestURL, certTestPin
					_, _ = w.Write([]byte("{}"))
				case "certificate/revoke":
					pin = ""
					_, _ = w.Write([]byte("{}"))
				default:
					http.NotFound(w, r)
				}
				return true
			})
			sh.tt.SetRendering(false)
			st := pageState[mobileRelayState](&sh.a.sw, "mobileRelay")
			wait := func(condition func() bool) {
				t.Helper()
				for end := time.Now().Add(5 * time.Second); time.Now().Before(end); {
					sh.frames(1)
					if condition() {
						return
					}
				}
				t.Fatalf("timed out, page shows %q", sh.tt.Texts())
			}
			check := func(want ...request) {
				t.Helper()
				mu.Lock()
				defer mu.Unlock()
				if !reflect.DeepEqual(calls, want) {
					t.Fatalf("requests = %#v, want %#v", calls, want)
				}
				calls = nil
			}
			wait(func() bool { return st.status != nil })
			if setup {
				sh.click(t, "Use a self-hosted relay")
				for _, ineligible := range []string{mobileRelayDefaultURL, "http://192.0.2.1", "https://RELAY.alma.now.:443", "https://alma-relay.yetoneful.workers.dev", "https://name:secret@relay.invalid"} {
					st.customRelayInput = ineligible
					sh.frames(2)
					if sh.tt.HasText("Check certificate") {
						t.Errorf("certificate trust offered for %q", ineligible)
					}
				}
				st.customRelayInput, st.customKeyInput = certTestURL+"/", " new-key "
				sh.frames(2)
			}
			inspect := func() {
				t.Helper()
				sh.click(t, "Check certificate")
				wait(func() bool { return sh.tt.HasText("Trust and enable") })
				check(request{"certificate", map[string]any{"serverUrl": certTestURL}})
				for _, text := range []string{"192.0.2.1:8443", "CN=Test CA", "2036-05-04", certTestPin[:32], certTestPin[32:]} {
					if !sh.tt.HasText(text) {
						t.Errorf("review missing %q", text)
					}
				}
			}
			inspect()
			sh.click(t, "Cancel")
			sh.frames(2)
			if sh.tt.HasText("Trust and enable") {
				t.Fatal("cancel kept trust action visible")
			}
			check()
			if setup {
				inspect()
				st.customRelayInput = "https://192.0.2.1:9443"
				sh.frames(2)
				if sh.tt.HasText("Trust and enable") {
					t.Fatal("the old review survived a port change")
				}
				st.customRelayInput = certTestURL
				sh.frames(2)
				check()
			}
			inspect()
			sh.click(t, "Trust and enable")
			wait(func() bool { return sh.tt.HasText("Remove trust") })
			body := map[string]any{"serverUrl": certTestURL, "relayCertSha256": certTestPin, "e2eEncryption": true}
			if setup {
				body["relayToken"] = "new-key"
			}
			check(request{"enable", body})
			sh.click(t, "Check certificate")
			wait(func() bool { return sh.tt.HasText(certTestPin[:32]) })
			if sh.tt.HasText("Trust and enable") {
				t.Fatal("already saved certificate prompted for trust again")
			}
			sh.click(t, "Cancel")
			sh.frames(2)
			check(request{"certificate", map[string]any{"serverUrl": certTestURL}})
			sh.click(t, "Remove trust")
			sh.frames(2)
			sh.click(t, "Use system trust")
			wait(func() bool { return !sh.tt.HasText("Remove trust") && !sh.tt.HasText("Use system trust") })
			check(request{"certificate/revoke", map[string]any{"serverUrl": certTestURL, "relayCertSha256": certTestPin}})
			if setup {
				// A different server's response must not be approvable, but
				// normal system-verified setup should still work.
				const other = "https://other.invalid"
				sh.click(t, "Use a self-hosted relay")
				st.customRelayInput = other
				sh.frames(2)
				sh.click(t, "Check certificate")
				wait(func() bool { return sh.tt.HasText("did not match this relay") })
				if sh.tt.HasText("Trust and enable") {
					t.Fatal("certificate for a different address can be saved")
				}
				check(request{"certificate", map[string]any{"serverUrl": other}})
				sh.click(t, "Use this relay")
				wait(func() bool { return !st.showCustomRelay })
				check(request{"enable", map[string]any{"serverUrl": other}})
			}
		})
	}
}
