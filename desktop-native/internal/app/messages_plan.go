package app

// Plan card for the ExitPlanMode tool: the plan's Markdown is the tool's
// only content, shown as a standalone card (in place of a raw tool row)
// with its approval state, while the AskUserQuestion card above the
// composer holds the Approve / feedback controls.

import (
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
	"github.com/yetone/alma/desktop-native/internal/theme"
)

// msgIsPlanToolName reports whether name is the ExitPlanMode tool (raw or
// normalized).
func msgIsPlanToolName(name string) bool {
	switch name {
	case "ExitPlanMode", "exit_plan_mode":
		return true
	}
	return strings.EqualFold(name, "exitplanmode")
}

// msgPlanText extracts the plan Markdown from an ExitPlanMode tool part.
func msgPlanText(pt *api.Part) string {
	in := msgInput(pt)
	if plan := msgStr(in["plan"]); strings.TrimSpace(plan) != "" {
		return plan
	}
	for _, wrap := range []string{"input", "rawInput", "args"} {
		if m, ok := in[wrap].(map[string]any); ok {
			if plan := msgStr(m["plan"]); strings.TrimSpace(plan) != "" {
				return plan
			}
		}
	}
	return ""
}

// msgIsPlanPart reports whether pt is an ExitPlanMode tool call carrying a
// plan body.
func msgIsPlanPart(pt *api.Part) bool {
	return pt.IsTool() && msgIsPlanToolName(msgToolName(pt)) && msgPlanText(pt) != ""
}

func msgPlanMaxH(c *ui.Context) float32 {
	_, wh := c.Size()
	if wh <= 0 {
		return 360
	}
	return max(200, min(wh*.5, 520))
}

// msgPlanCard draws the ExitPlanMode tool as a Markdown card without the
// surrounding tool frame.
func (a *App) msgPlanCard(c *ui.Context, p *theme.Palette, pt *api.Part) {
	plan := msgPlanText(pt)
	if plan == "" {
		a.toolBlock(c, p, pt)
		a.msgApprovalBlock(c, p, pt)
		return
	}
	s := a.msgMarkdown(p)
	title := i18n.T("planCard.title", "Plan")
	status := i18n.T("planCard.pending", "Waiting for approval")
	statusColor := p.MutedForeground
	approved, rejected := false, false
	switch pt.State {
	case "output-available", "done":
		status, statusColor, approved = i18n.T("planCard.approved", "Approved"), msgOK(p), true
	case "output-error", "output-denied", "permission-denied":
		status, statusColor, rejected = i18n.T("planCard.rejected", "Not approved"), p.Destructive, true
	}
	ui.Column(c.Key("plancard")).FillWidth().MinWidth(300).Radius(mgCardRadius).Border(1, p.Border).Background(p.Card).Children(func() {
		ui.Row(c.Key("planhead")).Padding(12, 9, 12, 9).Gap(8).AlignItems(ui.Center).Children(func() {
			ui.Text(c, title).FontSize(textSm).LineHeight(lhSm).FontWeight(600).TextColor(p.Foreground).Grow(1).Shrink(1).MinWidth(0)
			ui.Row(c.Key("planstatus")).Shrink(0).Gap(4).AlignItems(ui.Center).Children(func() {
				if approved {
					ui.Icon(c, msgIcCircleCheck).Size(12, 12).TextColor(statusColor)
				} else if rejected {
					ui.Icon(c, msgIcCircleX).Size(12, 12).TextColor(statusColor)
				}
				ui.Text(c, status).FontSize(textXs).LineHeight(lhXs).FontWeight(500).TextColor(statusColor)
			})
		})
		ui.Column(c).Height(1).Background(lineSoft(p))
		ui.Scroll(c.Key("planbody")).MaxHeight(msgPlanMaxH(c)).Children(func() {
			ui.Column(c).Padding(12, 10, 12, 12).Children(func() {
				markdown.View(c, plan, &s.prose)
			})
		})
	})
}
