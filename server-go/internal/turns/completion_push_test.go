package turns

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/yetone/alma/server-go/internal/nodebridge"
)

func TestNoCompletionNotificationForUnfinishedAttempts(t *testing.T) {
	for _, reason := range []string{"error", "tool-calls", "cancelled", "length", "captured"} {
		t.Run(reason, func(t *testing.T) {
			tr, _, _, notes, _ := localFinishTurn(t)
			req := nodebridge.TurnFinishRequest{Outcome: &nodebridge.TurnOutcome{
				MessageStorageID: "th--a", TotalUsage: usageJSON(10),
				AllSteps: json.RawMessage(`[{"finishReason":"` + reason + `"}]`),
			}}
			if reason == "captured" {
				req.CapturedError = &nodebridge.TurnError{Message: "Overloaded", StatusCode: 529}
			}
			if _, err := (localBridge{tr}).TurnFinish(context.Background(), req); err != nil {
				t.Fatal(err)
			}
			if len(*notes) != 0 {
				t.Fatalf("premature success: %+v", *notes)
			}
		})
	}
}
