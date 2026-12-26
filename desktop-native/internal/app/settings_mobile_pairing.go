package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// A disclosure grows from its own label. MyGo keeps pointer, keyboard,
// accessibility and reduced-motion behavior in sync with the arrow.
func mvDisclosure(c *ui.Context, p *theme.Palette, label string, open *bool, wide bool, body func()) {
	parts := ui.CollapsibleBase(c, open)
	tr := parts.Trigger.Label(label).AlignItems(ui.Center).Gap(sgIconX).Cursor(ui.CursorPointer).Radius(sgStep6)
	if wide {
		tr.MinHeight(sgRowH).Padding(0, sgCardPadX).Justify(ui.SpaceBetween)
	} else {
		tr.MinHeight(swControlH)
	}
	fg := p.Foreground
	if tr.Hovered() {
		fg = p.Primary
	}
	tr.Children(func() {
		sLabel(c, p, label).TextColor(fg)
		ui.Icon(c, siChevronDown).Size(14, 14).Rotate(180 * parts.Progress()).TextColor(p.MutedForeground)
	})
	parts.Panel(body)
}

func (st *mobileV1State) pairView(c *ui.Context, p *theme.Palette, a *App) {
	sgRowRule(c, p)
	w, _ := c.Size()
	narrow := w-swSidebarW-2*sgPagePadX < 510
	now := time.Now()
	valid := st.pairing != nil && st.pairing.ExpiresAt > now.UnixMilli()
	hasQR := valid && st.qrImg != nil
	var area ui.Element
	if narrow {
		area = ui.Column(c.Key("mv1-pair-small"))
	} else {
		area = ui.Row(c.Key("mv1-pair"))
	}
	alignment := ui.Start
	if narrow {
		alignment = ui.Center
	}
	area.Padding(sgStep24, sgCardPadX).AlignItems(alignment).Justify(ui.Center).Gap(sgStep24).Children(func() {
		const qrSize = 208
		if hasQR {
			// The PNG includes the scanner's four-module white quiet zone.
			ui.Box(c.Key("mv1-qr")).Size(qrSize, qrSize).Shrink(0).Background(ui.Hex("#ffffff")).Radius(sgRadius).Clip().Children(func() {
				ui.Image(c, st.qrImg).Size(qrSize, qrSize).Fit(ui.Contain)
			})
		} else if !valid {
			ui.Box(c).Size(qrSize, qrSize).AlignItems(ui.Center).Justify(ui.Center).Children(func() {
				if st.pairErr || st.readErr {
					ui.Icon(c, siCircleAlert).Size(28, 28).TextColor(p.Destructive)
				} else {
					g5Spinner(c, 22, p.MutedForeground)
				}
			})
		}
		col := ui.Column(c.Key("mv1-instructions")).Gap(sgFieldY).MinWidth(0).Shrink(1).Width(248).AlignItems(alignment)
		if narrow {
			col.WidthPercent(100).MaxWidth(320)
		} else if hasQR {
			col.Padding(sgStep24+sgStep8, 0, 0, 0)
		} else if !valid {
			col.MinHeight(qrSize).Justify(ui.Center)
		}
		col.Children(func() {
			if hasQR {
				ui.Text(c, mvText("pairTitle")).FontWeight(600).FontSize(19).LineHeight(1.3).TextColor(p.Foreground)
				ui.Text(c, mvText("pairDesc")).FontSize(textSm).LineHeight(lhSm).TextColor(p.SecondaryFg)
			} else if valid {
				sH3(c, p, mvText("pairManual"), 0)
			} else if st.pairErr || st.readErr {
				sLabel(c, p, mvText("pairError"))
			} else {
				sLabel(c, p, mvText("pairPreparing"))
			}
			if valid || st.pairErr {
				ui.Row(c).AlignItems(ui.Center).Gap(sgIconX).Wrap().Children(func() {
					if valid {
						seconds := max(int64(0), (st.pairing.ExpiresAt-now.UnixMilli()+999)/1000-15)
						if seconds > 0 {
							sDesc(c, p, mvText("pairExpires", "time", fmt.Sprintf("%d:%02d", seconds/60, seconds%60)), 0).TextColor(p.SecondaryFg).FontFeatures("tnum")
						} else {
							sDesc(c, p, mvText("pairPreparing"), 0)
						}
					}
					disabled := st.busy || st.poll.busy && (!valid || st.pairing.ExpiresAt-now.UnixMilli() <= 15_000)
					label := ""
					if !valid {
						label = mvText("pairRefresh")
					}
					if g5Button(c.Key("mv1-refresh"), p, g5Btn{v: g5Ghost, sm: true, icon: siMobileRelayRefreshCw, spin: st.action == "refreshed", title: mvText("pairRefresh"), disabled: disabled}, label).Clicked() && !disabled {
						currentURL := st.lastURL
						st.run(a, "refreshed", func(ctx context.Context) error {
							next, err := a.mobileHostOpenPairing(ctx)
							if err != nil {
								return err
							}
							a.update(func() {
								if currentURL == st.lastURL && next != nil {
									st.applyPairing(next)
								}
							})
							return nil
						})
					}
				})
			}
			if valid {
				if hasQR {
					mvDisclosure(c.Key("mv1-manual"), p, mvText("pairManual"), &st.manual, false, func() { st.manualView(c, p, alignment) })
				} else {
					st.manualView(c, p, alignment)
				}
			}
		})
	})
}

// Match the phone's five-character groups without changing the clipboard payload.
func mvManualCode(code string) string {
	if len(code) != 15 {
		return code
	}
	return code[:5] + "-" + code[5:10] + "-" + code[10:]
}

func (st *mobileV1State) manualView(c *ui.Context, p *theme.Palette, align ui.Align) {
	ui.Column(c).Gap(sgStep4).AlignItems(align).Children(func() {
		address := st.endpoint
		if address == "" {
			address = st.relay
		}
		if address != "" {
			ui.Text(c, address).FontSize(textSm).LineHeight(lhSm).TextColor(p.SecondaryFg).Selectable()
		}
		ui.Text(c, mvManualCode(st.pairing.ManualCode)).Font("monospace").FontSize(16).FontWeight(600).TextColor(p.Foreground).Selectable()
		if address != "" {
			label, icon := mvText("copyPair"), siMobileRelayCopy
			if time.Now().Before(st.copiedUntil) {
				label, icon = mvText("copied"), siCheck
			}
			if g5Button(c.Key("mv1-copy-code"), p, g5Btn{v: g5Outline, sm: true, icon: icon}, label).Clicked() {
				c.WriteClipboard(address + "|" + st.pairing.ManualCode)
				st.copiedUntil = time.Now().Add(2 * time.Second)
			}
		}
	})
}

func (st *mobileV1State) connectionDetails(c *ui.Context, p *theme.Palette, a *App, control *MobileHostControl, status MobileHostStatus) {
	sgRowRule(c, p)
	mvDisclosure(c.Key("mv1-details"), p, mvText("details"), &st.details, true, func() {
		ui.Column(c).Padding(0, sgCardPadX, sgCardPadY, sgCardPadX).Gap(sgFieldY).Children(func() {
			line := func(name, value string) {
				if value == "" {
					return
				}
				ui.Row(c).Gap(sgInlineX).AlignItems(ui.Center).Wrap().Children(func() {
					sDesc(c, p, name, 0).MinWidth(86).TextColor(p.SecondaryFg)
					ui.Text(c, value).FontSize(textSm).LineHeight(lhSm).TextColor(p.Foreground).Selectable().Shrink(1).MinWidth(0)
				})
			}
			if status.URL != "" {
				upstream := mvText("disconnected")
				if status.Upstream == "connected" {
					upstream = mvText("connected")
				}
				line("Alma", upstream)
				tls := mvText("starting")
				if status.TLS == "ready" {
					tls = mvText("ready")
				}
				line("TLS", tls)
				line(mvText("version"), status.Version)
				line(mvText("local"), st.endpoint)
				line(mvText("public"), st.relay)
			}
			if status.Error != "" {
				sDesc(c, p, status.Error, 0).TextColor(p.Destructive)
			}
			if st.probe != "" {
				sDesc(c, p, st.probe, 0).TextColor(p.SecondaryFg)
			}
			ui.Row(c).Wrap().Gap(sgInlineX).Children(func() {
				btn := func(key string, icon *ui.SVG) bool {
					return g5Button(c.Key("mv1-"+key), p, g5Btn{v: g5Outline, sm: true, icon: icon, disabled: st.busy}, mvText(key)).Clicked() && !st.busy
				}
				if status.URL != "" && control.PanelURL != nil && btn("openPanel", siExternalLink) {
					st.run(a, "panel", func(context.Context) error {
						panelURL := a.mobileHostPanelURL()
						if panelURL == "" {
							return errors.New("panel ticket unavailable")
						}
						a.update(func() { openExternal(panelURL) })
						return nil
					})
				}
				if status.URL != "" && control.Control != nil {
					if st.relay != "" && btn("probe", nil) {
						st.run(a, "probe", func(ctx context.Context) error {
							var result struct {
								Probe struct{ State, Detail string }
							}
							if err := control.Control(ctx, "ownerProbeTunnel", map[string]bool{"force": true}, &result); err != nil {
								return err
							}
							a.update(func() {
								if st.lastURL == status.URL {
									st.probe = result.Probe.State + " " + result.Probe.Detail
								}
							})
							return nil
						})
					}
					if st.logs == "" {
						if btn("logs", nil) {
							st.run(a, "logs", func(ctx context.Context) error {
								// Only export event metadata, never payloads or identifiers.
								var result struct {
									Items []struct{ At, Level, Code string }
								}
								if err := control.Control(ctx, "ownerLogs", map[string]int{"max": 100}, &result); err != nil {
									return err
								}
								data, err := json.Marshal(result.Items)
								if err == nil {
									a.update(func() {
										if st.lastURL == status.URL {
											st.logs = string(data)
										}
									})
								}
								return err
							})
						}
					} else if btn("copy", siMobileRelayCopy) {
						c.WriteClipboard(st.logs)
						st.logs = ""
						st.notice, st.noticeUntil = "copied", time.Now().Add(2*time.Second)
					}
				}
				if control.Restart != nil && btn("restart", siMobileRelayRefreshCw) {
					st.run(a, "restart", func(context.Context) error { return control.Restart() })
				}
			})
		})
	})
}

// Pairing and editing reuse the controls, never the user's selections.
func (st *mobileV1State) pickGrant(c *ui.Context, p *theme.Palette, key string, grant *mobileGrant) {
	ui.Row(c).Gap(sgIconX).Wrap().Children(func() {
		for _, preset := range []string{"full", "chat", "read"} {
			style := g5Outline
			if grant.preset == preset {
				style = g5Primary
			}
			if g5Button(c.Key(key+"-preset-"+preset), p, g5Btn{v: style, sm: true, disabled: st.busy}, mvText(preset)).Clicked() && !st.busy {
				grant.preset = preset
			}
		}
	})
	if grant.preset == "full" && (!st.policyKnown || st.auto) {
		sDesc(c, p, mvText("warning"), 0).TextColor(p.SecondaryFg)
	}
	if sCheckbox(c.Key(key+"-all"), p, mvText("all"), grant.all, st.busy) {
		grant.all = !grant.all
	}
	if !grant.all {
		for _, ws := range st.workspaces {
			checked := slices.Contains(grant.selected, ws.ID)
			if sCheckbox(c.Key(key+"-ws-"+ws.ID), p, ws.Title, checked, st.busy) {
				if checked {
					grant.selected = slices.DeleteFunc(grant.selected, func(id string) bool { return id == ws.ID })
				} else {
					grant.selected = append(grant.selected, ws.ID)
				}
			}
		}
		if len(grant.selected) == 0 {
			sDesc(c, p, mvText("choose"), 0)
		}
	}
}

func (st *mobileV1State) request(c *ui.Context, p *theme.Palette, a *App, control *MobileHostControl, req MobilePendingPairing) {
	sgRowRule(c, p)
	width, _ := c.Size()
	narrow := width-swSidebarW-2*sgPagePadX < 565
	var panel ui.Element
	if narrow {
		panel = ui.Column(c.Key("mv1-request-stack-" + req.RequestID))
	} else {
		panel = ui.Row(c.Key("mv1-request-" + req.RequestID)).Justify(ui.Center)
	}
	panel.Padding(sgStep24, sgCardPadX).AlignItems(ui.Center).Gap(sgStep24)
	if st.shownRequest != req.RequestID {
		st.shownRequest = req.RequestID
		panel.Jump(viewInKey{}, 0)
	}
	mgViewIn(panel)
	panel.Children(func() {
		phone := ui.Column(c).Gap(sgFieldY).AlignItems(ui.Center).Width(208).MinWidth(0)
		if narrow {
			phone.WidthPercent(100)
		}
		phone.Children(func() {
			ui.Row(c).Gap(sgInlineX).AlignItems(ui.Center).Children(func() {
				ui.Icon(c, siMobileRelaySmartphone).Size(18, 18).TextColor(p.Foreground).Shrink(0)
				sH3(c, p, req.Name, 0).Shrink(1).MinWidth(0).MaxLines(2).Ellipsis("…")
			})
			if st.pairing != nil && st.pairID == req.RequestID && st.pairing.ConfirmCode != "" {
				ui.Column(c).AlignItems(ui.Center).Gap(sgStep4).Children(func() {
					sLabel(c, p, mvText("pairConfirm")).TextColor(p.SecondaryFg)
					ui.Text(c, st.pairing.ConfirmCode).Font("monospace").FontWeight(600).FontSize(30).LetterSpacing(3).TextColor(p.Foreground)
				})
			}
			if req.Fingerprint != "" {
				sDesc(c, p, mvText("fingerprint")+"  "+req.Fingerprint, 0).TextColor(p.SecondaryFg).TextAlign(ui.Center).Selectable()
			}
		})
		grants := ui.Column(c).Width(286).Shrink(1).MinWidth(0).Gap(sgStackY)
		if narrow {
			grants.WidthPercent(100).MaxWidth(350)
		}
		grants.Children(func() {
			st.pickGrant(c, p, "mv1", &st.mobileGrant)
			ui.Row(c).Gap(sgInlineX).Wrap().Margin(sgStep4, 0, 0, 0).Children(func() {
				if g5Button(c.Key("mv1-reject-"+req.RequestID), p, g5Btn{v: g5Outline, disabled: st.busy}, mvText("reject")).Clicked() && !st.busy {
					st.run(a, "rejected", func(ctx context.Context) error { return a.mobileHostRejectPairing(ctx, req.RequestID) })
				}
				disabled := st.busy || (!st.all && (len(st.selected) == 0 || control.Control == nil)) || (req.ExpiresAt > 0 && req.ExpiresAt <= time.Now().UnixMilli())
				if g5Button(c.Key("mv1-approve-"+req.RequestID), p, g5Btn{v: g5Primary, disabled: disabled}, mvText("approve")).Clicked() && !disabled {
					preset, all, ids := st.preset, st.all, slices.Clone(st.selected)
					st.run(a, "approved", func(ctx context.Context) error {
						if all {
							return a.mobileHostApprovePairing(ctx, req.RequestID, preset)
						}
						return control.Control(ctx, "approvePairing", map[string]any{"request_id": req.RequestID, "preset": preset, "workspace_scope": "selected", "workspace_ids": ids}, nil)
					})
				}
			})
		})
	})
}

func mvGrant(dev MobilePairedDevice) mobileGrant {
	g := mobileGrant{preset: "read", all: dev.WorkspaceScope == "all", selected: slices.Clone(dev.WorkspaceIDs)}
	if slices.Contains(dev.Scopes, "control.session") {
		g.preset = "chat"
		if slices.Contains(dev.Scopes, "respond.approval") {
			g.preset = "full"
		}
	}
	return g
}

func (st *mobileV1State) deviceList(c *ui.Context, p *theme.Palette, a *App, control *MobileHostControl) {
	sRow(c, p, mvText("devices"), "", func() {
		if len(st.pending) > 0 {
			return
		}
		label, icon := mvText("pairAnother"), siMobileRelayQrCode
		if st.addPhone {
			label, icon = i18n.T("common.cancel", "Cancel"), siX
		}
		if g5Button(c.Key("mv1-add"), p, g5Btn{v: g5Outline, sm: true, icon: icon, disabled: st.busy}, label).Clicked() && !st.busy {
			st.addPhone = !st.addPhone
			st.clearCode()
			st.editing = ""
			st.notice = ""
			st.epoch++
			st.poll.kick()
		}
	})
	for _, dev := range st.devices {
		id := dev.DeviceID
		g := mvGrant(dev)
		scope := mvText("selected")
		if g.all {
			scope = mvText("all")
		}
		sgRowFree(c, p, func() {
			ui.Row(c).Gap(sgInlineX).AlignItems(ui.Center).Children(func() {
				ui.Icon(c, siMobileRelaySmartphone).Size(17, 17).TextColor(p.SecondaryFg).Shrink(0)
				ui.Column(c).MinWidth(0).Shrink(1).Gap(sgTextY).Children(func() {
					sLabel(c, p, dev.Name).MaxLines(2).Ellipsis("…")
					sDesc(c, p, mvText(g.preset)+" · "+scope, 0)
				})
			})
		}, func() {
			label := mvText("edit")
			if control.Control == nil {
				label = mvText("revoke")
			}
			if st.editing == id {
				label = i18n.T("common.cancel", "Cancel")
			}
			if g5Button(c.Key("mv1-edit-"+id), p, g5Btn{v: g5Ghost, sm: true, disabled: st.busy}, label).Clicked() && !st.busy {
				if st.editing == id {
					st.editing = ""
				} else {
					st.editing, st.edit, st.removing = id, g, control.Control == nil
				}
			}
		})
		if st.editing != id {
			continue
		}
		ui.Column(c.Key("mv1-editor-"+id)).Padding(sgStep4, sgCardPadX, sgCardPadY, sgCardPadX).Gap(sgStackY).Children(func() {
			if st.removing {
				sLabel(c, p, mvText("removeHint"))
				ui.Row(c).Children(func() {
					if g5Button(c.Key("mv1-remove-"+id), p, g5Btn{v: g5Destructive, sm: true, disabled: st.busy}, mvText("remove")).Clicked() && !st.busy {
						st.run(a, "removed", func(ctx context.Context) error { return a.mobileHostRevokeDevice(ctx, id) })
					}
				})
				return
			}
			st.pickGrant(c, p, "edit-"+id, &st.edit)
			ui.Row(c).Gap(sgInlineX).Wrap().Justify(ui.SpaceBetween).Children(func() {
				if g5Button(c.Key("mv1-revoke-"+id), p, g5Btn{v: g5DestructiveOutline, sm: true, disabled: st.busy}, mvText("revoke")).Clicked() && !st.busy {
					st.removing = true
				}
				disabled := st.busy || (!st.edit.all && len(st.edit.selected) == 0)
				if g5Button(c.Key("mv1-save-"+id), p, g5Btn{v: g5Primary, sm: true, disabled: disabled}, mvText("save")).Clicked() && !disabled {
					input := map[string]any{"device_id": id, "preset": st.edit.preset, "workspace_scope": "all"}
					if !st.edit.all {
						input["workspace_scope"], input["workspace_ids"] = "selected", slices.Clone(st.edit.selected)
					}
					st.run(a, "saved", func(ctx context.Context) error { return control.Control(ctx, "updateDeviceGrants", input, nil) })
				}
			})
		})
	}
}
