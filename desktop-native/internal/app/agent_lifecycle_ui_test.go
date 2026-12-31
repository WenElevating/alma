package app

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
)

// The typing row words the agent's preparation instead of a generic
// "Thinking..." (agent_prepare_progress), and says which try it is.
func TestAgentPrepareProgressWordsTheTypingRow(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	base := time.UnixMilli(1_800_000_000_000)
	oldNow := y2RetryNow
	y2RetryNow = func() time.Time { return base }
	t.Cleanup(func() { y2RetryNow = oldNow })

	a, _ := liveApp()
	label := func() string {
		got, _ := a.y2TypingLabel()
		return got
	}
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": true}))
	if got := label(); got != "Thinking..." {
		t.Fatalf("before any stage = %q", got)
	}

	for stage, want := range map[string]string{
		"spawn":      "Starting the agent…",
		"initialize": "Starting the agent…",
		"session":    "Preparing the agent's session…",
		"model":      "Setting the agent's model…",
		"permission": "Restoring the agent's permissions…",
		"verify":     "Checking the agent…",
	} {
		a.handleEvent(ev("agent_prepare_progress", map[string]any{"threadId": "t1", "stage": stage, "attempt": 1, "maxAttempts": 3}))
		if got := label(); got != want {
			t.Fatalf("stage %s = %q, want %q", stage, got, want)
		}
	}

	// The preparation is tried again: the retry notice words it as the agent's,
	// counting down, never quoting what the agent printed.
	a.handleEvent(ev("generation_retry", map[string]any{
		"threadId": "t1", "attempt": 2, "maxAttempts": 3, "retryInMs": 3000, "layer": "agent", "message": "\"zcode-acp\" failed to start: EADDRINUSE",
	}))
	if got := label(); got != "Restarting the agent · retrying in 3s (2/3)…" {
		t.Fatalf("agent retry notice = %q", got)
	}
	y2RetryNow = func() time.Time { return base.Add(3 * time.Second) }
	if got := label(); got != "Restarting the agent · retrying (2/3)…" {
		t.Fatalf("agent retry in flight = %q", got)
	}

	// The second try's stages say which try they are.
	a.handleEvent(ev("agent_prepare_progress", map[string]any{"threadId": "t1", "stage": "spawn", "attempt": 2, "maxAttempts": 3}))
	if got := label(); got != "Starting the agent… (try 2/3)" {
		t.Fatalf("second try = %q", got)
	}
	// Another thread's stage is not this one's.
	a.handleEvent(ev("agent_prepare_progress", map[string]any{"threadId": "t2", "stage": "verify", "attempt": 2, "maxAttempts": 3}))
	if got := label(); got != "Starting the agent… (try 2/3)" {
		t.Fatalf("another thread's stage leaked: %q", got)
	}
	// Ready and failed both end the stage.
	a.handleEvent(ev("agent_prepare_progress", map[string]any{"threadId": "t1", "stage": "ready", "attempt": 2, "maxAttempts": 3}))
	if got := label(); got != "Thinking..." {
		t.Fatalf("after ready = %q", got)
	}
	a.handleEvent(ev("agent_prepare_progress", map[string]any{"threadId": "t1", "stage": "verify", "attempt": 3, "maxAttempts": 3}))
	a.handleEvent(ev("agent_prepare_progress", map[string]any{"threadId": "t1", "stage": "failed", "attempt": 3, "maxAttempts": 3}))
	if got := label(); got != "Thinking..." {
		t.Fatalf("after failed = %q", got)
	}
	// An upstream retry keeps quoting its own reason.
	a.handleEvent(ev("generation_retry", map[string]any{"threadId": "t1", "attempt": 2, "maxAttempts": 6, "retryInMs": 2000, "message": "Connection reset"}))
	if got := label(); got != "Connection reset · retrying in 2s (2/6)…" {
		t.Fatalf("upstream retry = %q", got)
	}
}

// A generation error ends the turn on this client even when the server sent
// that frame alone: the thread must not stay "generating", which hid Retry.
func TestGenerationErrorSettlesTheThreadAndKeepsItsCode(t *testing.T) {
	a, ts := liveApp()
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": true}))
	if !a.generating["t1"] {
		t.Fatal("not generating before the error")
	}
	a.handleEvent(ev("generation_error", map[string]any{"threadId": "t1", "error": "Agent permissions changed", "agent": map[string]any{"code": "AGENT_VERIFY_FAILED"}}))
	if a.generating["t1"] {
		t.Fatal("still generating after generation_error: the card could not offer Retry")
	}
	if _, ok := ux50Since["t1"]; ok {
		t.Fatal("the hover card still counts this turn as working")
	}
	if ts.lastError != "Agent permissions changed" || ts.lastErrCode != "AGENT_VERIFY_FAILED" {
		t.Fatalf("error %q code %q", ts.lastError, ts.lastErrCode)
	}
	// A later error without a code is worded the plain way again.
	a.handleEvent(ev("generation_error", map[string]any{"threadId": "t1", "error": "boom"}))
	if ts.lastErrCode != "" {
		t.Fatalf("a plain error kept the old code %q", ts.lastErrCode)
	}
	// A turn that ends normally is untouched by this.
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": true}))
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": false}))
	if a.generating["t1"] {
		t.Fatal("still generating after the turn ended")
	}
}

// hasExact is a button's own label among the rendered texts (a hint may
// also start with the same word: "Retry reconnects it…").
func hasExact(tt *ui.Tester, want string) bool {
	for _, s := range tt.Texts() {
		if s == want {
			return true
		}
	}
	return false
}

// The error card words an agent's failure by its code and offers Retry; the
// server's own sentence waits under Details. A missing agent offers Settings.
func TestAgentErrorCardIsWordedByCode(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	a, ts := liveApp()
	ts.data.Messages = []api.Message{mustMsg("u1", "user", "fix the bug", 0)}
	frame := func() *ui.Tester {
		tt := ui.NewTester(a.View, 1200, 800)
		tt.Frame()
		return tt
	}

	// What the server used to say, worded the plain way: an internal sentence.
	ts.lastError, ts.lastErrCode = "Agent permissions changed", ""
	if tt := frame(); !tt.HasText("Generation error") || !tt.HasText("Agent permissions changed") {
		t.Fatalf("plain error card = %v", tt.Texts())
	}

	ts.lastError, ts.lastErrCode, ts.lastErrAttempts = "Agent permissions changed", "AGENT_VERIFY_FAILED", 3
	tt := frame()
	if !tt.HasText("The agent's settings don't match this conversation") {
		t.Fatalf("coded title missing: %v", tt.Texts())
	}
	if !tt.HasText("Tried 3 times. Retry reconnects it with the settings this conversation saved.") {
		t.Fatalf("coded hint missing: %v", tt.Texts())
	}
	if tt.HasText("Agent permissions changed") {
		t.Fatalf("the server's sentence is shown before Details is opened: %v", tt.Texts())
	}
	if !hasExact(tt, "Retry") || hasExact(tt, "Continue") {
		t.Fatalf("a failed preparation offers Retry, never Continue: %v", tt.Texts())
	}
	ts.errDetailOpen = true
	if tt := frame(); !tt.HasText("Agent permissions changed") {
		t.Fatalf("Details does not show the server's sentence: %v", tt.Texts())
	}
	ts.errDetailOpen = false

	ts.lastError, ts.lastErrCode, ts.lastErrAttempts = "Bundled ZCode ACP bridge is missing", "AGENT_BRIDGE_MISSING", 0
	tt = frame()
	if !tt.HasText("The agent isn't installed on this computer") || !hasExact(tt, "Open Settings") || hasExact(tt, "Retry") {
		t.Fatalf("a missing agent opens Settings and offers no retry: %v", tt.Texts())
	}

	// A thread still generating keeps its card without Retry (the turn is live).
	ts.lastError, ts.lastErrCode = "x", "AGENT_VERIFY_FAILED"
	a.handleEvent(ev("thread_generating", map[string]any{"id": "t1", "isGenerating": true}))
	ts.lastError, ts.lastErrCode = "x", "AGENT_VERIFY_FAILED"
	if tt := frame(); hasExact(tt, "Retry") {
		t.Fatalf("Retry offered while the thread is generating: %v", tt.Texts())
	}
}
