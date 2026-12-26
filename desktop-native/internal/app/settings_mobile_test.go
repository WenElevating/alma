package app

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeMobileHost is the MobileHostControl a test installs.
type fakeMobileHost struct {
	mu         sync.Mutex
	descriptor MobilePairingInfo
	pending    []MobilePendingPairing
	devices    []MobilePairedDevice
	opens      int
	approved   []string
	rejected   []string
	revoked    []string
}

func (f *fakeMobileHost) control() *MobileHostControl {
	return &MobileHostControl{
		Status: func() MobileHostStatus {
			return MobileHostStatus{State: "running", Enabled: true, Upstream: "connected", TLS: "ready", Version: "0.28.3", Port: 1, URL: "http://127.0.0.1:1"}
		},
		PanelURL: func() string { return "http://127.0.0.1:1/panel" },
		Stop:     func() {},
		OpenPairing: func(context.Context) (*MobilePairingInfo, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.opens++
			d := f.descriptor
			return &d, nil
		},
		PendingPairings: func(context.Context) ([]MobilePendingPairing, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			return append([]MobilePendingPairing(nil), f.pending...), nil
		},
		ApprovePairing: func(_ context.Context, requestID, preset string) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.approved = append(f.approved, requestID+"|"+preset)
			return nil
		},
		RejectPairing: func(_ context.Context, requestID string) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.rejected = append(f.rejected, requestID)
			return nil
		},
		Devices: func(context.Context) ([]MobilePairedDevice, error) {
			f.mu.Lock()
			defer f.mu.Unlock()
			return append([]MobilePairedDevice{}, f.devices...), nil
		},
		RevokeDevice: func(_ context.Context, deviceID string) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.revoked = append(f.revoked, deviceID)
			return nil
		},
	}
}

func TestSettingsMobileV1Pairing(t *testing.T) {
	now := time.Now().UnixMilli()
	f := &fakeMobileHost{
		descriptor: MobilePairingInfo{
			URI: "dsh-pair://v1?pairing_id=p-1&challenge=c-1&endpoint=https%3A%2F%2F192.0.2.1%3A5000", ExpiresAt: now + 120_000, TTLMs: 120_000,
			ManualCode: "ABCD-EFGH", ConfirmCode: "912345",
		},
	}
	sh := newSettingsHarness(t, "mobileV1", 840)
	sh.tt.SetRendering(false)
	ctrl := f.control()
	ctrl.SetEnabled = func(bool) error { return nil }
	ctrl.Restart = func() error { return nil }
	updates := make(chan map[string]any, 1)
	ctrl.Control = func(_ context.Context, method string, input, out any) error {
		if method == "updateDeviceGrants" {
			updates <- input.(map[string]any)
		}
		return nil
	}
	sh.a.SetMobileHost(ctrl)

	has := func(text string) bool { return sh.tt.HasText(text) }
	waitFor := func(what string, ok func() bool) {
		t.Helper()
		for i := 0; i < 200 && !ok(); i++ {
			sh.frames(1)
			time.Sleep(5 * time.Millisecond)
		}
		if !ok() {
			t.Fatalf("timeout waiting for %s; texts: %q", what, sh.tt.Texts())
		}
	}

	waitFor("scan", func() bool { return has("Scan to pair") && has("New code") })
	st := pageState[mobileV1State](&sh.a.sw, "mobileV1")
	if st.qrImg == nil || st.qrURI != f.descriptor.URI {
		t.Fatal("missing QR")
	}
	for _, hidden := range []string{"ABCD-EFGH", "192.0.2.1", "running", "0.28.3", "Restart", "Confirm code", "Open in browser"} {
		if has(hidden) {
			t.Errorf("initial screen shows %q", hidden)
		}
	}
	sh.click(t, "Pair manually")
	sh.frames(1)
	sh.tt.Advance(250 * time.Millisecond)
	sh.frames(3)
	if !has("ABCD-EFGH") || !has("https://192.0.2.1:5000") {
		t.Fatalf("manual pairing needs address and code, got %q", sh.tt.Texts())
	}
	sh.click(t, "Pair manually")
	sh.frames(1)
	sh.tt.Advance(250 * time.Millisecond)
	sh.frames(3)
	sh.click(t, "Connection details")
	sh.frames(1)
	sh.tt.Advance(250 * time.Millisecond)
	sh.frames(3)
	if !has("0.28.3") || !has("Restart") {
		t.Fatalf("missing details %q", sh.tt.Texts())
	}
	sh.click(t, "Connection details")
	sh.frames(1)
	sh.tt.Advance(250 * time.Millisecond)
	sh.frames(3)
	f.mu.Lock()
	opens := f.opens
	f.mu.Unlock()
	if opens != 1 {
		t.Fatalf("opening details changed the pairing code %d times", opens)
	}
	// Auto-renew: a window close to expiry is replaced by a fresh one.
	st.pairing.ExpiresAt = time.Now().UnixMilli() + 5_000
	st.poll.kick()
	waitFor("renew", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.opens >= 2
	})
	waitFor("fresh window", func() bool {
		return st.pairing != nil && st.pairing.ExpiresAt > time.Now().UnixMilli()+60_000
	})
	if !strings.HasPrefix(st.qrURI, "dsh-pair://v1?") {
		t.Fatalf("qrURI = %q", st.qrURI)
	}
	f.mu.Lock()
	f.pending = []MobilePendingPairing{{RequestID: "p-1", Name: "Pixel 9", Fingerprint: "fp-1"}}
	f.mu.Unlock()
	st.poll.kick()
	waitFor("confirmation", func() bool { return has("Pixel 9") && has("Approve") })
	if !has("912345") || has("New code") || !has("All workspaces") || !has("fp-1") {
		t.Fatalf("request details: %q", sh.tt.Texts())
	}
	// Approve sends the pending request with the full preset over all workspaces.
	sh.click(t, "Approve")
	waitFor("approve", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.approved) == 1
	})
	f.mu.Lock()
	gotApproved := f.approved[0]
	f.mu.Unlock()
	if gotApproved != "p-1|full" {
		t.Fatalf("approved = %q, want p-1|full", gotApproved)
	}
	waitFor("approve settled", func() bool { return !st.busy })

	f.mu.Lock()
	f.pending = []MobilePendingPairing{{RequestID: "other", Name: "Other phone", Fingerprint: "fp-2"}}
	f.mu.Unlock()
	st.poll.kick()
	waitFor("second request", func() bool { return has("Other phone") })
	if has("912345") {
		t.Fatal("previous confirmation code shown for a different phone")
	}
	sh.click(t, "Reject")
	waitFor("reject", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return !st.busy && len(f.rejected) == 1 && f.rejected[0] == "other"
	})
	f.mu.Lock()
	f.pending = nil
	f.devices = []MobilePairedDevice{{DeviceID: "d-1", Name: "Pixel 9", WorkspaceScope: "all", Scopes: []string{"read.session"}}}
	f.mu.Unlock()
	st.poll.kick()
	waitFor("paired", func() bool { return has("Pixel 9") && has("Pair another phone") })
	if has("New code") || has("Revoke") {
		t.Fatal("paired phone should be the primary view")
	}
	sh.click(t, "Edit access")
	waitFor("access editor", func() bool { return has("Save access") })
	sh.click(t, "Save access")
	waitFor("save access", func() bool { return !st.busy && len(updates) > 0 })
	if got := <-updates; got["device_id"] != "d-1" || got["preset"] != "read" || got["workspace_scope"] != "all" {
		t.Fatalf("grant = %+v", got)
	}

	sh.click(t, "Edit access")
	sh.frames(4)
	sh.click(t, "Revoke")
	sh.frames(4)
	f.mu.Lock()
	first := len(f.revoked)
	f.mu.Unlock()
	if first != 0 {
		t.Fatal("revoked without confirmation")
	}
	sh.click(t, "Confirm removal")
	waitFor("revoke", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return !st.busy && len(f.revoked) == 1 && f.revoked[0] == "d-1"
	})
	sh.click(t, "Pair another phone")
	waitFor("another QR", func() bool { return st.qrImg != nil && has("Scan to pair") })
	sh.click(t, "Cancel")
	waitFor("dismiss pairing", func() bool { return st.qrImg == nil && !has("Scan to pair") })
	f.mu.Lock()
	f.devices = nil
	f.mu.Unlock()
	st.poll.kick()
	waitFor("last phone removed", func() bool { return has("Scan to pair") && !has("Pixel 9") })
}

func TestSettingsMobileV1ManualCode(t *testing.T) {
	if got := mvManualCode("ABCD23456789XYZ"); got != "ABCD2-34567-89XYZ" {
		t.Fatalf("manual code format %q", got)
	}
	if got := mvManualCode("short"); got != "short" {
		t.Fatalf("unexpected transformation %q", got)
	}
}
