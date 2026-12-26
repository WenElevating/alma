package app

// Settings → Mobile (dsh-mobile): pairs the dsh-mobile app through the local
// mobile.v1 host (dsh-mobile's Flutter client). This is deliberately separate
// from Alma's own Remote Access (mobileRelay) page: the two systems use
// different pairing codes, credentials and clients.

import (
	"context"
	"net/url"
	"slices"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

func init() {
	settingsPages["mobileV1"] = (*App).settingsMobileV1
}

type mobileV1Workspace struct {
	ID    string `json:"workspace_id"`
	Title string
}

type mobileGrant struct {
	preset   string
	all      bool
	selected []string
}

type mobileV1State struct {
	mobileGrant
	edit                                 mobileGrant
	editing, probe, logs                 string
	lastURL                              string
	auto, active, policyKnown            bool
	workspaces                           []mobileV1Workspace
	endpoint, relay                      string
	refreshAdmin                         time.Time
	poll                                 g5Poller
	pairing                              *MobilePairingInfo
	qrURI                                string
	qrImg                                ui.ImageSource
	pending                              []MobilePendingPairing
	devices                              []MobilePairedDevice
	busy                                 bool
	epoch                                uint64
	action, notice, pairID, shownRequest string
	noticeUntil, copiedUntil             time.Time
	actionErr, pairErr, readErr          bool
	manual, details, removing, addPhone  bool
}

// mobileV1QRImage renders text as a QR image (nil when it does not encode).
func mobileV1QRImage(text string) ui.ImageSource {
	q := mobileRelayQREncode(text)
	if q == nil {
		return nil
	}
	img, err := ui.DecodeImage(mobileRelayQRPNG(q, (q.size+8)*6, 4))
	if err != nil {
		return nil
	}
	return img
}

// applyPairing stores a fresh pairing window in st.
func (st *mobileV1State) applyPairing(next *MobilePairingInfo) {
	st.pairing = next
	st.pairErr = false
	st.endpoint, st.pairID = "", ""
	st.copiedUntil = time.Time{}
	if u, err := url.Parse(next.URI); err == nil {
		st.endpoint = u.Query().Get("endpoint")
		st.pairID = u.Query().Get("pairing_id")
	}
	st.qrURI = next.URI
	st.qrImg = mobileV1QRImage(next.URI)
}

// Visibility follows the task. Once paired, a fresh code is issued only
// when the user asks to add another phone.
func (st *mobileV1State) pollHost(a *App, control *MobileHostControl, status MobileHostStatus) {
	if st.busy {
		return
	}
	epoch := st.epoch
	addPhone := st.addPhone
	renew := !st.awaitingPhone() && (st.pairing == nil || st.pairing.ExpiresAt-time.Now().UnixMilli() <= 15_000)
	refreshAdmin := control.Control != nil && time.Since(st.refreshAdmin) > 10*time.Second
	st.poll.poll(a, time.Second, func() func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		pending, pendingErr := a.mobileHostPendingPairings(ctx)
		devices, devicesErr := a.mobileHostDevices(ctx)
		var next *MobilePairingInfo
		var renewErr error
		// A request consumes its QR. Never rotate the confirmation code while
		// the owner is comparing it with the one on the phone.
		if renew && pendingErr == nil && len(pending) == 0 && (addPhone || (devicesErr == nil && len(devices) == 0)) {
			next, renewErr = a.mobileHostOpenPairing(ctx)
		}
		var policy struct{ Enabled, Active bool }
		var workspaces struct{ Items []mobileV1Workspace }
		var tunnel struct {
			Tunnel struct {
				Relay   string
				Enabled bool
			}
		}
		var policyErr, workspaceErr, tunnelErr error
		if refreshAdmin {
			policyErr = control.Control(ctx, "ownerApprovalPolicy", nil, &policy)
			tunnelErr = control.Control(ctx, "ownerTunnel", nil, &tunnel)
			workspaceErr = control.Control(ctx, "ownerWorkspaces", nil, &workspaces)
		}
		return func() {
			if a.mobileHostStatus().URL != status.URL || epoch != st.epoch {
				return
			}
			if refreshAdmin {
				if policyErr == nil {
					st.auto, st.active, st.policyKnown = policy.Enabled, policy.Active, true
				}
				if workspaceErr == nil {
					st.workspaces = workspaces.Items
				}
				if tunnelErr == nil {
					st.relay = ""
					if tunnel.Tunnel.Enabled {
						st.relay = tunnel.Tunnel.Relay
					}
				}
				if policyErr == nil && workspaceErr == nil && tunnelErr == nil {
					st.refreshAdmin = time.Now()
				}
			}
			if pendingErr == nil {
				if len(st.pending) > 0 && (len(pending) == 0 || pending[0].RequestID != st.pending[0].RequestID) {
					st.mobileGrant = mobileGrant{preset: "full", all: true}
					st.clearCode()
				}
				st.pending = pending
				if len(pending) > 0 {
					st.manual = false
				}
			}
			if devicesErr == nil {
				if len(devices) > 0 && st.notice == "approved" && len(devices) > len(st.devices) {
					st.notice = ""
				}
				st.devices = devices
				if len(devices) > 0 && !st.addPhone && len(st.pending) == 0 {
					st.clearCode()
				}
				if st.editing != "" && !slices.ContainsFunc(devices, func(d MobilePairedDevice) bool { return d.DeviceID == st.editing }) {
					st.editing = ""
				}
			}
			if next != nil {
				st.applyPairing(next)
			} else if renewErr != nil {
				st.pairErr = true
			}
			st.readErr = pendingErr != nil || devicesErr != nil
		}
	})
}

func (st *mobileV1State) awaitingPhone() bool {
	return st.notice == "approved" && time.Now().Before(st.noticeUntil)
}

func (st *mobileV1State) clearCode() {
	st.pairing, st.qrImg = nil, nil
	st.pairID, st.qrURI = "", ""
	st.manual, st.pairErr = false, false
}

func mvText(key string, args ...any) string { return i18n.T("settings.mobileV1."+key, "", args...) }

// run serializes writes and invalidates any older poll before it can put a
// consumed code or an out-of-date grant back on screen.
func (st *mobileV1State) run(a *App, action string, fn func(context.Context) error) {
	if st.busy {
		return
	}
	st.epoch++
	epoch := st.epoch
	st.busy, st.action, st.actionErr, st.notice = true, action, false, ""
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := fn(ctx)
		cancel()
		a.update(func() {
			if epoch != st.epoch {
				return
			}
			st.busy, st.action, st.actionErr = false, "", err != nil
			if err == nil {
				switch action {
				case "approved", "rejected":
					st.addPhone = false
					st.clearCode()
					st.pending = nil
					st.mobileGrant = mobileGrant{preset: "full", all: true}
				case "saved", "removed":
					st.editing = ""
				case "policy":
					st.auto = !st.auto
					if !st.auto {
						st.active = false
					}
				}
				switch action {
				case "approved", "rejected", "saved", "removed", "refreshed":
					st.notice, st.noticeUntil = action, time.Now().Add(3*time.Second)
				}
			}
			st.refreshAdmin = time.Time{}
			st.poll.kick()
		})
	}()
}

func (a *App) settingsMobileV1(c *ui.Context, p *theme.Palette) {
	st := pageState[mobileV1State](&a.sw, "mobileV1")
	status := a.mobileHostStatus()
	control := a.mobileHost.Load()
	if st.lastURL != status.URL {
		// Keep the poller's in-flight guard until its completion callback.
		*st = mobileV1State{lastURL: status.URL, poll: st.poll, epoch: st.epoch + 1}
		st.poll.kick()
	}
	if st.preset == "" {
		st.preset, st.all = "full", true
	}
	running := status.State == "running" && status.URL != "" && control != nil
	if running {
		st.pollHost(a, control, status)
	}
	sGroup(c, p, "", func() {
		label, desc := mvText("enable"), ""
		switch {
		case control == nil:
			desc = mvText("unavailable")
		case status.State == "failed" || status.State == "degraded":
			desc = mvText("failed")
		case !status.Enabled && !running:
			desc = mvText("off")
		case !running:
			desc = mvText("starting")
		}
		sRow(c, p, label, desc, func() {
			if running {
				ui.Box(c).Size(sgStep6, sgStep6).Radius(sgStep4).Background(msgGreen(p))
				sDesc(c, p, mvText("ready"), 0).TextColor(p.SecondaryFg).Margin(0, sgInlineX, 0, 0)
			}
			if control != nil && control.SetEnabled != nil {
				click := sSwitch(c.Key("mobile-access"), p, label, status.Enabled != (st.action == "access"))
				if click && !st.busy {
					st.run(a, "access", func(context.Context) error { return control.SetEnabled(!status.Enabled) })
				}
			}
		})
		if running {
			if len(st.pending) > 0 {
				st.request(c, p, a, control, st.pending[0])
			} else if (len(st.devices) == 0 || st.addPhone) && !st.awaitingPhone() {
				st.pairView(c, p, a)
			}
			if len(st.devices) > 0 {
				st.deviceList(c, p, a, control)
			}
		}
		if st.actionErr || (running && st.readErr) || st.busy || (st.notice != "" && time.Now().Before(st.noticeUntil)) {
			ui.Row(c).Padding(sgRowPadY, sgCardPadX).Gap(sgIconX).AlignItems(ui.Center).Children(func() {
				switch {
				case st.busy:
					g5Spinner(c, textSm, p.Foreground)
					sLabel(c, p, mvText("working"))
				case st.actionErr || st.readErr:
					sLabel(c, p, mvText("actionError")).TextColor(p.Destructive)
				default:
					ui.Icon(c, siCheck).Size(14, 14).TextColor(msgGreen(p))
					sLabel(c, p, mvText(st.notice))
				}
			})
		}
	})
	if control == nil || (!status.Enabled && !running) {
		return
	}
	sGroup(c, p, "", func() {
		if running && st.policyKnown && control.Control != nil {
			desc := ""
			if st.active {
				desc = mvText("autoActive")
			}
			label, on := mvText("auto"), st.auto
			sRow(c, p, label, desc, func() {
				if sSwitch(c.Key("mv1-auto"), p, label, on != (st.action == "policy")) && !st.busy {
					st.run(a, "policy", func(ctx context.Context) error {
						return control.Control(ctx, "ownerSetApprovalPolicy", map[string]bool{"enabled": !on}, nil)
					})
				}
			})
		}
		st.connectionDetails(c, p, a, control, status)
	})
}
