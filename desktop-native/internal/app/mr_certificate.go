package app

import (
	"encoding/hex"
	"net/url"
	"strings"
	"unicode"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// A review belongs to one address and its current saved fingerprint. Replacing
// the pointer also discards late responses after cancellation or an edit.
type mrCertificateReview struct {
	url, saved      string
	editing, revoke bool
	leaf            *api.MobileRelayCertificate
	err             string
}

func (a *App) mobileRelayEnableCustom(st *mobileRelayState, target, key, pin string) {
	body := map[string]any{"serverUrl": target}
	if key = strings.TrimSpace(key); key != "" {
		body["relayToken"] = key
	}
	if pin != "" {
		body["relayCertSha256"], body["e2eEncryption"] = pin, true
	}
	a.mobileRelayPost(st, "enable", body, func(ok bool) {
		if ok {
			st.customRelayInput, st.customKeyInput, st.showCustomRelay, st.cert = "", "", false, nil
		}
	})
}

func (a *App) mobileRelayCheckCertificate(st *mobileRelayState, review *mrCertificateReview) {
	client := a.client
	if client == nil || st.busy {
		return
	}
	st.cert = review
	go func() {
		leaf, err := client.MobileRelayCertificate(a.ctx, review.url)
		a.update(func() {
			if st.cert != review {
				return
			}
			if err != nil {
				review.err = err.Error()
				return
			}
			if _, err := hex.DecodeString(leaf.SHA256); leaf.ServerURL != review.url || err != nil || len(leaf.SHA256) != 64 || strings.ToLower(leaf.SHA256) != leaf.SHA256 {
				review.err = i18n.T("settings.mobileRelay.certificate.invalid", "The certificate response did not match this relay. Check again.")
				return
			}
			review.leaf = leaf
		})
	}()
}

func (a *App) mobileRelayCertificateBlock(c *ui.Context, p *theme.Palette, st *mobileRelayState, target, pin string, editing bool) {
	u, err := url.Parse(target)
	if err != nil || !strings.HasPrefix(target, "https://") || u.User != nil || u.Hostname() == "" || strings.ContainsAny(target, "?#\\") || strings.HasSuffix(u.Host, ":") {
		return
	}
	switch strings.ToLower(strings.TrimRight(u.Hostname(), ".")) {
	case "relay.alma.now", "alma-relay.yetoneful.workers.dev":
		return
	}
	T := i18n.T
	text := func(s string, color ui.Color) ui.Element {
		return ui.Text(c, s).FontSize(textXs).LineHeight(lhXs).TextColor(color)
	}
	review := st.cert
	if review == nil || review.err != "" {
		if pin != "" {
			text(T("settings.mobileRelay.certificate.saved", "Only the saved certificate is accepted. End-to-end encryption is required."), p.MutedForeground)
		}
		ui.Row(c).Gap(sgInlineX).Wrap().Children(func() {
			if g5Button(c.Key("mr-cert-check"), p, g5Btn{v: g5Outline, sm: true, icon: siMobileRelayShieldCheck, disabled: st.busy}, T("settings.mobileRelay.certificate.check", "Check certificate")).Clicked() {
				a.mobileRelayCheckCertificate(st, &mrCertificateReview{url: target, saved: pin, editing: editing})
			}
			if pin != "" && g5Button(c.Key("mr-cert-remove"), p, g5Btn{v: g5DestructiveOutline, sm: true, disabled: st.busy}, T("settings.mobileRelay.certificate.remove", "Remove trust")).Clicked() {
				st.cert = &mrCertificateReview{url: target, saved: pin, editing: editing, revoke: true}
			}
		})
		if review != nil {
			text(review.err, p.Destructive).Selectable()
		}
		return
	}

	ui.Column(c.Key("mr-cert-review")).Gap(sgFieldY).Padding(sgListItemPad).Radius(swCardRadius).Border(1, p.Border).Children(func() {
		text(target, p.Foreground).FontWeight(600).Selectable()
		leaf := review.leaf
		fingerprint := pin
		if review.revoke {
			text(T("settings.mobileRelay.certificate.revokeHint", "Remove this saved certificate? Alma will return to system verification and may disconnect."), p.Foreground)
		} else if leaf == nil {
			text(T("settings.mobileRelay.certificate.checking", "Checking certificate…"), p.MutedForeground)
			fingerprint = ""
		} else {
			fingerprint = leaf.SHA256
			if leaf.Trusted {
				text(T("settings.mobileRelay.certificate.trusted", "The system trusts this certificate."), p.MutedForeground)
			} else {
				text(T("settings.mobileRelay.certificate.untrusted", "The system does not trust this certificate."), p.Destructive)
			}
			// Untrusted issuers can include line breaks or bidi controls.
			issuer := strings.Map(func(r rune) rune {
				if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
					return -1
				}
				return r
			}, leaf.Issuer)
			text(T("settings.mobileRelay.certificate.issuer", "Issuer: {{issuer}}", "issuer", issuer), p.MutedForeground).MaxLines(3).Ellipsis("…").Selectable()
			text(T("settings.mobileRelay.certificate.expiry", "Expires: {{expiry}}", "expiry", leaf.ExpiresAt), p.MutedForeground).Selectable()
			if pin == fingerprint {
				text(T("settings.mobileRelay.certificate.matches", "This certificate matches your saved fingerprint."), p.Foreground)
			} else if pin != "" {
				text(T("settings.mobileRelay.certificate.changed", "The certificate has changed. Verify the new fingerprint before replacing the saved one."), p.Destructive)
			}
		}
		if len(fingerprint) == 64 {
			text("SHA-256", p.MutedForeground)
			text(fingerprint[:32]+"\n"+fingerprint[32:], p.Foreground).Font(theme.FontMono).Selectable()
		}
		if leaf != nil && pin != fingerprint {
			text(T("settings.mobileRelay.certificate.verify", "Compare the full SHA-256 fingerprint with your server over a separate trusted channel. Only trust an exact match. This enables end-to-end encryption. Pair your phone again."), p.Foreground)
		}
		ui.Row(c).Gap(sgInlineX).Wrap().Children(func() {
			if g5Button(c.Key("mr-cert-cancel"), p, g5Btn{v: g5Outline, sm: true, disabled: st.busy}, T("common.cancel", "Cancel")).Clicked() {
				st.cert = nil
			}
			if review.revoke {
				if g5Button(c.Key("mr-cert-revoke"), p, g5Btn{v: g5DestructiveOutline, sm: true, disabled: st.busy}, T("settings.mobileRelay.certificate.revert", "Use system trust")).Clicked() {
					a.mobileRelayPost(st, "certificate/revoke", map[string]any{"serverUrl": target, "relayCertSha256": pin}, func(ok bool) {
						if ok {
							st.cert = nil
						}
					})
				}
			} else if leaf != nil && pin != fingerprint && g5Button(c.Key("mr-cert-trust"), p, g5Btn{v: g5Primary, sm: true, disabled: st.busy}, T("settings.mobileRelay.certificate.trust", "Trust and enable")).Clicked() {
				key := ""
				if editing {
					key = st.customKeyInput
				}
				a.mobileRelayEnableCustom(st, target, key, fingerprint)
			}
		})
	})
}
