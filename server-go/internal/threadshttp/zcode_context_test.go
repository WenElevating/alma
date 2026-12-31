package threadshttp

import (
	"context"
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/routetest"
)

func TestZcodeNativeContextGauge(t *testing.T) {
	db, reg, svc := setupB26(t)
	settled(t, db)
	exec(t, db, `UPDATE chat_threads SET model='zcode-acp:p:m', metadata=json_set(metadata,'$.agentContextMode','native','$.agentBinding.sessionId','s') WHERE id='t'`)
	svc.IdleGauge = func(context.Context, string, string, string) (*jsonx.Object, string) {
		t.Fatal("a local transcript estimate bypassed managed ZCode usage")
		return nil, ""
	}
	used := 220475.0
	node := &b29Node{resp: func(*jsonx.Object) *jsonx.Object {
		gauge := jsonx.NewObject()
		gauge.Set("contextWindow", 500000.0)
		gauge.Set("fixedOverhead", 603500.0)
		gauge.Set("wireRatio", 1.0)
		gauge.Set("hostZone", "UTC")
		gauge.Set("nativeContextTokens", used)
		gauge.Set("nativeContextAt", 1798642849712.0)
		return gauge
	}}
	svc.Node = node.call
	const path = "/api/threads/t/context-usage?model=zcode-acp:p:m"
	got := routetest.Obj(t, reg, "GET", path, "", 200)
	if got.Val("totalTokens") != used || got.Val("usagePercent") != 44.1 {
		t.Fatal(string(jsonx.Marshal(got)))
	}
	used = 501000
	if got := routetest.Obj(t, reg, "GET", path, "", 200); got.Val("totalTokens") != used {
		t.Fatal("real overflow was hidden")
	}
	exec(t, db, `UPDATE chat_messages SET metadata='{"isCompactionIndicator":true,"compactedTokens":100}',created_at='2026-12-30T15:25:00.757Z' WHERE id='a'`)
	if got := routetest.Obj(t, reg, "GET", path, "", 200); got.Val("totalTokens") == used {
		t.Fatal("pre-compact snapshot survived")
	}
}
