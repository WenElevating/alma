package app

import (
	"encoding/json"
	"testing"

	"github.com/yetone/alma/desktop-native/internal/api"
)

func TestMsgPlanPart(t *testing.T) {
	pt := &api.Part{Type: "tool-ExitPlanMode", ToolName: "ExitPlanMode", Input: json.RawMessage("{\"plan\":\"# Title\\n\\nbody\"}")}
	if !msgIsPlanPart(pt) || msgPlanText(pt) != "# Title\n\nbody" {
		t.Fatalf("plan part: %v %q", msgIsPlanPart(pt), msgPlanText(pt))
	}
	nested := &api.Part{Type: "tool-ExitPlanMode", Input: json.RawMessage("{\"rawInput\":{\"plan\":\"# Nested\"}}")}
	if !msgIsPlanPart(nested) || msgPlanText(nested) != "# Nested" {
		t.Fatalf("nested plan: %q", msgPlanText(nested))
	}
	empty := &api.Part{Type: "tool-ExitPlanMode", ToolName: "ExitPlanMode", Input: json.RawMessage(`{}`)}
	if msgIsPlanPart(empty) || msgPlanText(empty) != "" {
		t.Fatalf("empty plan should fall back to the tool card")
	}
	read := &api.Part{Type: "tool-Read", ToolName: "Read", Input: json.RawMessage(`{"plan":"x"}`)}
	if msgIsPlanPart(read) {
		t.Fatal("other tools with a plan field are not plan calls")
	}
}
