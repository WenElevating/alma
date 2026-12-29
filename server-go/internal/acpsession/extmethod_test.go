package acpsession

import (
	"context"
	"testing"

	"github.com/yetone/alma/server-go/ai/jsjson"
)

func TestLiveExtMethodNeverSpawnsAndReportsMissing(t *testing.T) {
	m := &Manager{sessions: map[string]*Session{}}
	if _, found := m.LiveExtMethod(context.Background(), "no-such-thread", "_alma/zcode/cancelSubagent", jsjson.Obj("taskId", "a")); found {
		t.Fatal("expected found=false for a thread with no live agent")
	}
}
