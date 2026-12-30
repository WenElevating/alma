package app

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/yetone/alma/desktop-native/internal/api"
	"github.com/yetone/alma/desktop-native/internal/i18n"
)

func TestUxTimeoutHeadlinesAreLocalizedAndSpecific(t *testing.T) {
	i18n.SetLanguage("zh-CN")
	defer i18n.SetLanguage("en")

	idle := uxKnownErrorHeadline("Stream timed out after 1 attempts: Stream timed out (the provider sent no data for 240s)")
	if !strings.Contains(idle, "空闲超时") || strings.Contains(idle, "server answered") {
		t.Fatalf("idle timeout headline = %q", idle)
	}
	other := uxKnownErrorHeadline("session/compact timed out")
	if !strings.Contains(other, "超时") || strings.Contains(other, "server answered") {
		t.Fatalf("generic timeout headline = %q", other)
	}
}

func TestContextCompactionStartedClearsLastError(t *testing.T) {
	a := &App{states: map[string]*threadState{}, current: "th1"}
	ts := &threadState{lastError: "Stream timed out (the provider sent no data for 240s)", lastErrKey: "zcode-acp", errDetailOpen: true}
	a.states["th1"] = ts
	var e api.Event
	if err := json.Unmarshal([]byte(`{"type":"context_compaction_started","data":{"threadId":"th1"}}`), &e); err != nil {
		t.Fatal(err)
	}
	a.cvOnEvent(e)
	if ts.lastError != "" || ts.errDetailOpen {
		t.Fatalf("lastError not cleared: %+v", ts)
	}
}
