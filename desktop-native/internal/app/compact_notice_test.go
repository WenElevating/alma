package app

import (
	"testing"
	"time"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
)

func TestCompactHeldWhileTheAgentWorks(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	a, ts := liveApp()
	a.cmp.models = []api.CmpModel{{ProviderID: "zcode-acp", ProviderType: "acp", ID: "glm", Name: "GLM"}}
	ts.data = &api.ThreadWithMessages{Thread: api.Thread{ID: "t1", Title: "Hello", UpdatedAt: time.Now().UTC().Format(time.RFC3339), Model: "zcode-acp:glm"}}
	if a.cmpCompactBusy("t1") {
		t.Fatal("held while the agent is idle")
	}
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": true}))
	if !a.cmpCompactBusy("t1") {
		t.Fatal("not held while the agent works: the server would only answer busy")
	}
	// A thread on Alma's own pipeline may compact while it generates: there the
	// summariser runs beside the turn, as before.
	ts.data = &api.ThreadWithMessages{Thread: api.Thread{ID: "t1", Title: "Hello", Model: "openai:gpt-5"}}
	a.cmp.models = append(a.cmp.models, api.CmpModel{ProviderID: "openai", ProviderType: "openai", ID: "gpt-5", Name: "GPT"})
	if a.cmpCompactBusy("t1") {
		t.Fatal("held for a thread that is not an agent's")
	}
	if a.cmpCompactBusy("") {
		t.Fatal("the home composer has no agent to hold")
	}
}

func TestCompactRefusalIsWordedByCode(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	busy := cmpCompactRefusal("busy")
	if busy == "" || busy == "Session is busy" {
		t.Fatalf("busy = %q, want the client's own words", busy)
	}
	if got := cmpCompactRefusal("native_unavailable"); got == "" || got == "The agent is not running" {
		t.Fatalf("native_unavailable = %q", got)
	}
	// Anything else keeps the server's text.
	for _, code := range []string{"", "nothing_to_compact", "already_compacting", "native_compact_failed"} {
		if got := cmpCompactRefusal(code); got != "" {
			t.Errorf("%q worded as %q", code, got)
		}
	}
	if cmpCompactBusyNotice() != busy {
		t.Fatal("the gauge and the composer say different things about a busy agent")
	}
}

// The gauge's "Compact now" on a working agent: a calm notice at once, no request.
func TestGaugeCompactSaysBusyAtOnce(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	a, ts := liveApp()
	a.client = &api.Client{}
	a.cmp.models = []api.CmpModel{{ProviderID: "zcode-acp", ProviderType: "acp", ID: "glm", Name: "GLM"}}
	ts.data = &api.ThreadWithMessages{Thread: api.Thread{ID: "t1", Title: "Hello", UpdatedAt: time.Now().UTC().Format(time.RFC3339), Model: "zcode-acp:glm"}}
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": true}))
	a.cvCompactNow()
	if !a.cv.gaugeNotice || a.cv.gaugeErr != cmpCompactBusyNotice() || a.cv.gaugeBusy {
		t.Fatalf("gauge notice %v, err %q, busy %v", a.cv.gaugeNotice, a.cv.gaugeErr, a.cv.gaugeBusy)
	}
	if a.cmp.compacting["t1"] {
		t.Fatal("a request went out for a busy agent")
	}
}
