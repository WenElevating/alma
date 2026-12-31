package turns

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/nodebridge"
)

func TestZcodeQuotaReset(t *testing.T) {
	now := time.Date(2026, 12, 30, 15, 56, 22, 0, time.UTC)
	e := &nodebridge.TurnError{Message: `{"code":-32603,"message":"[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-31 02:22:46 重置。][id]"}`}
	got := publicGenerationError(e, now)
	if got.Val("type") != "usage_limit" || got.Val("code") != "quota_exceeded" || got.Val("retryable") != false || got.Val("resetAt") != "2026-12-30T18:22:46.000Z" || fatalProviderError(e) != "usage-limit" {
		t.Fatalf("%v %v %v", got.Val("type"), got.Val("resetAt"), fatalProviderError(e))
	}
	if publicGenerationError(e, now.Add(5*time.Hour)).Val("resetAt") != nil {
		t.Fatal("stale reset")
	}
	if publicGenerationError(&nodebridge.TurnError{Message: "[1308] tool failed"}, now).Val("type") != nil {
		t.Fatal("unrelated number")
	}
}

func TestZcodeQuotaCapturedEvent(t *testing.T) {
	tr, th, _, _ := failureNoticeTurn(t, "user")
	reason := "error"
	o := &nodebridge.TurnOutcome{MessageStorageID: "th--a", TotalUsage: usageJSON(10), TurnEndReason: &reason, AllSteps: json.RawMessage(`[{"finishReason":"error"}]`)}
	_, err := (localBridge{tr}).TurnFinish(context.Background(), nodebridge.TurnFinishRequest{Outcome: o, CapturedError: &nodebridge.TurnError{
		Message: "[1308][已达到 5 小时的使用上限。您的限额将在 2099-12-31 02:22:46 重置。][id]",
	}})
	if err != nil {
		t.Fatal(err)
	}
	th.mu.Lock()
	defer th.mu.Unlock()
	for _, event := range th.sent {
		if event.typ != "generation_error" {
			continue
		}
		v, _ := jsonx.Parse([]byte(event.data))
		payload, _ := jsonx.AsObject(v)
		details, ok := jsonx.AsObject(payload.Val("details"))
		if !ok || details.Val("type") != "usage_limit" || details.Val("resetAt") != "2099-12-30T18:22:46.000Z" {
			t.Fatal("captured failure lost the quota details")
		}
		return
	}
	t.Fatal("missing generation_error")
}
