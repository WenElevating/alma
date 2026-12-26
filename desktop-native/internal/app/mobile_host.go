package app

// The dsh-mobile (mobile.v1) host sidecar started by main.go. The settings
// page reads its status and drives QR pairing through this small control
// block, so the app package does not import the mobilehost package (which is
// unavailable in the wasm web build).

import "context"

// MobileHostStatus is the settings-page snapshot of the mobile.v1 host.
type MobileHostStatus struct {
	Enabled                bool
	Version, Upstream, TLS string
	// State is "starting", "running", "stopped" or "failed".
	State string
	// Port is the loopback port when running.
	Port int
	// URL is the loopback base URL when running.
	URL string
	// Error is the last launch/supervision error, if any.
	Error string
}

// MobilePairingInfo is the settings-page view of one open pairing window.
type MobilePairingInfo struct {
	// URI is the dsh-pair://v1 payload the QR encodes.
	URI string
	// ExpiresAt is the window's expiry in Unix milliseconds.
	ExpiresAt int64
	// TTLMs is the window's total lifetime in milliseconds.
	TTLMs int64
	// ManualCode is the code typed on the phone when it cannot scan.
	ManualCode string
	// ConfirmCode is compared on both screens after scanning.
	ConfirmCode string
}

// MobilePendingPairing is one phone pairing request waiting for approval.
type MobilePendingPairing struct {
	RequestID   string
	Name        string
	Fingerprint string
	ExpiresAt   int64
}

// MobilePairedDevice is one active paired device.
type MobilePairedDevice struct {
	DeviceID       string
	Name           string
	WorkspaceIDs   []string
	WorkspaceScope string
	Scopes         []string
	CreatedAt      int64
}

// MobileHostControl is installed by main.go after the host starts.
type MobileHostControl struct {
	SetEnabled func(bool) error
	Restart    func() error
	Control    func(context.Context, string, any, any) error
	// Status returns the current host snapshot.
	Status func() MobileHostStatus
	// PanelURL returns the local pairing panel URL, or "" when not running.
	PanelURL func() string
	// Stop terminates the host process.
	Stop func()
	// OpenPairing opens a pairing window (invalidating earlier open ones).
	OpenPairing func(ctx context.Context) (*MobilePairingInfo, error)
	// PendingPairings lists phone requests waiting for this computer's answer.
	PendingPairings func(ctx context.Context) ([]MobilePendingPairing, error)
	// ApprovePairing approves a pending request with a permission preset.
	ApprovePairing func(ctx context.Context, requestID, preset string) error
	// RejectPairing rejects a pending request.
	RejectPairing func(ctx context.Context, requestID string) error
	// Devices lists active paired devices.
	Devices func(ctx context.Context) ([]MobilePairedDevice, error)
	// RevokeDevice revokes one paired device.
	RevokeDevice func(ctx context.Context, deviceID string) error
}

// SetMobileHost installs the host control block (nil clears it).
func (a *App) SetMobileHost(c *MobileHostControl) {
	a.mobileHost.Store(c)
}

// mobileHostStatus returns the host snapshot, or a stopped state when no
// host was installed (client-only/web builds).
func (a *App) mobileHostStatus() MobileHostStatus {
	c := a.mobileHost.Load()
	if c == nil || c.Status == nil {
		return MobileHostStatus{State: "stopped"}
	}
	return c.Status()
}

// mobileHostPanelURL returns the pairing panel URL, or "".
func (a *App) mobileHostPanelURL() string {
	c := a.mobileHost.Load()
	if c == nil || c.PanelURL == nil {
		return ""
	}
	return c.PanelURL()
}

// StopMobileHost stops the host process if one was installed.
func (a *App) StopMobileHost() {
	c := a.mobileHost.Load()
	if c != nil && c.Stop != nil {
		c.Stop()
	}
}

// mobileHostOpenPairing opens a pairing window through the installed host.
func (a *App) mobileHostOpenPairing(ctx context.Context) (*MobilePairingInfo, error) {
	c := a.mobileHost.Load()
	if c == nil || c.OpenPairing == nil {
		return nil, errMobileHostUnavailable
	}
	return c.OpenPairing(ctx)
}

// mobileHostPendingPairings lists pending phone pairing requests.
func (a *App) mobileHostPendingPairings(ctx context.Context) ([]MobilePendingPairing, error) {
	c := a.mobileHost.Load()
	if c == nil || c.PendingPairings == nil {
		return nil, errMobileHostUnavailable
	}
	return c.PendingPairings(ctx)
}

// mobileHostApprovePairing approves a pending request with a preset.
func (a *App) mobileHostApprovePairing(ctx context.Context, requestID, preset string) error {
	c := a.mobileHost.Load()
	if c == nil || c.ApprovePairing == nil {
		return errMobileHostUnavailable
	}
	return c.ApprovePairing(ctx, requestID, preset)
}

// mobileHostRejectPairing rejects a pending request.
func (a *App) mobileHostRejectPairing(ctx context.Context, requestID string) error {
	c := a.mobileHost.Load()
	if c == nil || c.RejectPairing == nil {
		return errMobileHostUnavailable
	}
	return c.RejectPairing(ctx, requestID)
}

// mobileHostDevices lists active paired devices.
func (a *App) mobileHostDevices(ctx context.Context) ([]MobilePairedDevice, error) {
	c := a.mobileHost.Load()
	if c == nil || c.Devices == nil {
		return nil, errMobileHostUnavailable
	}
	return c.Devices(ctx)
}

// mobileHostRevokeDevice revokes one paired device.
func (a *App) mobileHostRevokeDevice(ctx context.Context, deviceID string) error {
	c := a.mobileHost.Load()
	if c == nil || c.RevokeDevice == nil {
		return errMobileHostUnavailable
	}
	return c.RevokeDevice(ctx, deviceID)
}

var errMobileHostUnavailable = mobileHostError("mobile host is not available")

type mobileHostError string

func (e mobileHostError) Error() string { return string(e) }
