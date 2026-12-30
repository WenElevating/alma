package acpsession

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"testing"

	"github.com/yetone/alma/server-go/ai"
	"github.com/yetone/alma/server-go/ai/jsjson"
)

// testdata/acp_stream_golden.json is processACPFullStream (server.ts) run by
// node over testdata/acp_stream_cases.json, with the same session-manager
// lookups and side-channel results stubbed in.

type streamCase struct {
	Name          string                       `json:"name"`
	Parts         []json.RawMessage            `json:"parts"`
	SideChannel   map[string]SideChannelResult `json:"sideChannel"`
	Parents       map[string]string            `json:"parents"`
	Async         []string                     `json:"async"`
	TaskSessions  map[string]string            `json:"taskSessions"`
	SubagentReads map[string][][]SubagentBlock `json:"subagentReads"`
}

func (r *SideChannelResult) UnmarshalJSON(b []byte) error {
	var v struct {
		Output  any  `json:"output"`
		IsError bool `json:"isError"`
	}
	err := json.Unmarshal(b, &v)
	r.Output, r.IsError = v.Output, v.IsError
	return err
}

type scriptedReader struct {
	reads [][]SubagentBlock
	n     int
}

func (r *scriptedReader) ReadBlocks() []SubagentBlock {
	defer func() { r.n++ }()
	if r.n < len(r.reads) {
		return r.reads[r.n]
	}
	return nil
}

func streamPartOf(t *testing.T, raw json.RawMessage) ai.StreamPart {
	var m struct {
		Type, ID, Text, Delta, ToolName, ToolCallID string
		ProviderExecuted                            *bool
		File                                        *ai.GeneratedFile
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	obj := jsonObj(t, raw)
	p := ai.StreamPart{Type: m.Type, ID: m.ID, Text: m.Text, Delta: m.Delta, ToolName: m.ToolName, ToolCallID: m.ToolCallID,
		ProviderExecuted: m.ProviderExecuted, File: m.File}
	if v, ok := obj.Get("input"); ok {
		p.Input = v
	}
	if v, ok := obj.Get("output"); ok {
		p.Output = v
	}
	if v, ok := obj.Get("error"); ok {
		p.Error = v
	}
	return p
}

func jsonObj(t *testing.T, raw []byte) *jsjson.Object {
	v, err := jsjson.Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	return v.(*jsjson.Object)
}

func normalize(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestProcessFullStreamGolden(t *testing.T) {
	var cases []streamCase
	var golden []struct {
		Name    string `json:"name"`
		Yields  []any  `json:"yields"`
		OnError int    `json:"onError"`
		Error   *string
	}
	for f, dst := range map[string]any{"testdata/acp_stream_cases.json": &cases, "testdata/acp_stream_golden.json": &golden} {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, dst); err != nil {
			t.Fatal(f, err)
		}
	}
	if len(cases) != len(golden) {
		t.Fatal("golden is stale")
	}
	for i, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			side := NewSideChannel()
			for k, v := range c.SideChannel {
				side.Record("thread", k, v)
			}
			readers := map[string]*scriptedReader{}
			onErr := 0
			d := StreamDeps{
				ThreadID:      "thread",
				ToolParent:    func(id string) string { return c.Parents[id] },
				IsAsyncLaunch: func(id string) bool { return slices.Contains(c.Async, id) },
				TaskSession:   func(id string) string { return c.TaskSessions[id] },
				SideChannel:   side,
				SubagentReader: func(_, tid string) interface{ ReadBlocks() []SubagentBlock } {
					r := &scriptedReader{reads: c.SubagentReads[tid]}
					readers[tid] = r
					return r
				},
				OnError: func(error) { onErr++ },
			}
			stream := func(yield func(ai.StreamPart) bool) {
				for _, raw := range c.Parts {
					if !yield(streamPartOf(t, raw)) {
						return
					}
				}
			}
			var yields []any
			err := ProcessFullStream(stream, d, func(m ai.UIMessage) bool {
				yields = append(yields, normalize(t, map[string]any{"role": m.Role, "parts": m.Parts}))
				return true
			})
			g := golden[i]
			if g.Name != c.Name {
				t.Fatal("golden order")
			}
			if len(yields) != len(g.Yields) {
				t.Fatalf("%d yields, want %d", len(yields), len(g.Yields))
			}
			for j := range yields {
				if !reflect.DeepEqual(yields[j], g.Yields[j]) {
					a, _ := json.Marshal(yields[j])
					b, _ := json.Marshal(g.Yields[j])
					t.Fatalf("yield %d:\n got %s\nwant %s", j, a, b)
				}
			}
			if onErr != g.OnError {
				t.Fatalf("onError %d, want %d", onErr, g.OnError)
			}
			if (err == nil) != (g.Error == nil) || err != nil && err.Error() != *g.Error {
				t.Fatalf("err %v, want %v", err, g.Error)
			}
		})
	}
}

func TestSideChannelAndSettle(t *testing.T) {
	c := NewSideChannel()
	c.Record("thread", "a", SideChannelResult{Output: "x"})
	if r, ok := c.Get("thread", "a_dup_3"); !ok || r.Output != "x" {
		t.Fatal("dup base")
	}
	for i := range maxSideChannelResults + 5 {
		c.Record("thread", string(rune('A'+i%26))+jsjson.FormatNumber(float64(i)), SideChannelResult{})
	}
	if _, ok := c.Get("thread", "a"); ok || len(c.m) != maxSideChannelResults {
		t.Fatal("not bounded")
	}
	if s := SettleUnfinishedToolPart("output-available", "o", nil); s.State != "output-available" || s.Output != "o" {
		t.Fatal(s)
	}
	if s := SettleUnfinishedToolPart("input-available", "kept", nil); s.State != "output-available" || s.Output != "kept" {
		t.Fatal(s)
	}
	if s := SettleUnfinishedToolPart("input-available", "", nil); s.State != "output-error" || s.ErrorText != NoToolResultRecorded || s.Output != nil {
		t.Fatal(s)
	}
	if s := SettleUnfinishedToolPart("input-streaming", nil, &SideChannelResult{Output: "bad", IsError: true}); s.ErrorText != "bad" {
		t.Fatal(s)
	}
	if s := SettleUnfinishedToolPart("input-streaming", nil, &SideChannelResult{}); s.State != "output-available" || s.Output != "" {
		t.Fatal(s)
	}
}

func TestSideChannelSequenceAndDelete(t *testing.T) {
	c := NewSideChannel()
	if c.Seq() != 0 {
		t.Fatalf("initial seq=%d", c.Seq())
	}
	c.Record("thread", "call_1", SideChannelResult{Output: "first"})
	seq1 := c.Seq()
	if seq1 != 1 {
		t.Fatalf("seq1=%d", seq1)
	}
	// GetSince ignores writes at or before minSeq (exact and _dup_N base).
	if _, ok := c.GetSince("thread", "call_1", seq1); ok {
		t.Fatal("GetSince returned stale exact result at minSeq")
	}
	if _, ok := c.GetSince("thread", "call_1_dup_1", seq1); ok {
		t.Fatal("GetSince returned stale base result at minSeq")
	}
	if r, ok := c.GetSince("thread", "call_1_dup_1", seq1-1); !ok || r.Output != "first" {
		t.Fatalf("GetSince missed valid result: %+v %v", r, ok)
	}
	// A newer write advances Seq and becomes visible to GetSince(..., seq1).
	c.Record("thread", "call_1", SideChannelResult{Output: "second"})
	if r, ok := c.GetSince("thread", "call_1_dup_1", seq1); !ok || r.Output != "second" {
		t.Fatalf("GetSince missed newer result: %+v %v", r, ok)
	}
	// Delete removes both exact and _dup_N base entries.
	c.Record("thread", "call_2", SideChannelResult{Output: "base"})
	c.Record("thread", "call_2_dup_1", SideChannelResult{Output: "dup"})
	c.Delete("thread", "call_2_dup_1")
	if _, ok := c.Get("thread", "call_2"); ok {
		t.Fatal("Delete(dup) left base entry")
	}
	if _, ok := c.Get("thread", "call_2_dup_1"); ok {
		t.Fatal("Delete(dup) left exact entry")
	}
	// Clear drops entries while keeping Seq monotonic.
	beforeClear := c.Seq()
	c.BeginAttempt("thread")
	if _, ok := c.Get("thread", "call_1"); ok {
		t.Fatal("Clear left entry")
	}
	if c.Seq() != beforeClear {
		t.Fatalf("Clear reset Seq from %d to %d", beforeClear, c.Seq())
	}
}

func TestACPToolTerminalOrder(t *testing.T) {
	const missing = "AI_NoSuchToolError: Model tried to call unavailable tool 'acp.acp_provider_agent_dynamic_tool'. No tools are available."
	for _, tc := range []struct {
		name           string
		events         []ai.StreamPart
		state, errText string
	}{
		{"registration then success", []ai.StreamPart{{Type: "tool-error", Error: missing}, {Type: "tool-result", Output: "done"}}, "output-available", ""},
		{"registration after success", []ai.StreamPart{{Type: "tool-result", Output: "done"}, {Type: "tool-error", Error: missing}}, "output-available", ""},
		{"real error then late result", []ai.StreamPart{{Type: "tool-error", Error: "denied"}, {Type: "tool-result", Output: "late"}}, "output-error", "denied"},
		{"late input cannot reopen failure", []ai.StreamPart{{Type: "tool-error", Error: "denied"}, {Type: "tool-call"}, {Type: "tool-result", Output: "late"}}, "output-error", "denied"},
		{"real error after registration", []ai.StreamPart{{Type: "tool-error", Error: missing}, {Type: "tool-error", Error: "exit 1"}}, "output-error", "exit 1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var last ai.UIMessage
			err := ProcessFullStream(func(yield func(ai.StreamPart) bool) {
				if !yield(ai.StreamPart{Type: "tool-input-start", ID: "c", ToolName: "Bash"}) {
					return
				}
				for _, part := range tc.events {
					part.ToolCallID = "c"
					if !yield(part) {
						return
					}
				}
			}, StreamDeps{}, func(m ai.UIMessage) bool { last = m; return true })
			if err != nil {
				t.Fatal(err)
			}
			p := last.Parts[0]
			if p.State != tc.state || (tc.errText == "" && (p.ErrorText != nil || p.Output != "done")) ||
				(tc.errText != "" && (p.ErrorText == nil || *p.ErrorText != tc.errText)) {
				t.Fatalf("state=%s, output=%v, error=%v", p.State, p.Output, p.ErrorText)
			}
		})
	}
}

func TestParallelThreadsDoNotShareCallIDs(t *testing.T) {
	side := NewSideChannel()
	fence := side.BeginAttempt("B")
	var last ai.UIMessage
	err := ProcessFullStream(func(yield func(ai.StreamPart) bool) {
		if !yield(ai.StreamPart{Type: "tool-input-start", ID: "1", ToolName: "Write"}) {
			return
		}
		side.Record("A", "1", SideChannelResult{Denied: true, IsError: true, Output: "private denial"})
		yield(ai.StreamPart{Type: "tool-result", ToolCallID: "1", Output: "in B"})
	}, StreamDeps{ThreadID: "B", MinSideSeq: fence, SideChannel: side}, func(m ai.UIMessage) bool { last = m; return true })
	if err != nil {
		t.Fatal(err)
	}
	if p := last.Parts[0]; p.State != "output-available" || p.ErrorText != nil || p.Output != "in B" {
		t.Fatalf("A's denial poisoned B's result: %+v", p)
	}
}

func TestSideChannelDenialPrecedesLateStreamResult(t *testing.T) {
	side := NewSideChannel()
	var last ai.UIMessage
	err := ProcessFullStream(func(yield func(ai.StreamPart) bool) {
		if !yield(ai.StreamPart{Type: "tool-input-start", ID: "c", ToolName: "Write"}) {
			return
		}
		side.Record("thread", "c", SideChannelResult{Denied: true, IsError: true, Output: "not now", ApprovalDecision: jsjson.Obj("action", "deny")})
		yield(ai.StreamPart{Type: "tool-result", ToolCallID: "c", Output: "late"})
	}, StreamDeps{ThreadID: "thread", SideChannel: side}, func(m ai.UIMessage) bool { last = m; return true })
	if err != nil {
		t.Fatal(err)
	}
	p := last.Parts[0]
	if p.State != "permission-denied" || p.ErrorText == nil || *p.ErrorText != "Permission denied (not now)" || p.Output != nil ||
		jsjson.MarshalString(p.Extra) != `{"toolName":"Write","approvalDecision":{"action":"deny"}}` {
		t.Fatalf("lost denial: %+v", p)
	}
}

func TestProcessFullStreamDuplicateAndCrossTurnSideChannelGuard(t *testing.T) {
	// 1. Within the same turn, a duplicate tool_use id must NOT inherit the
	// earlier tool's cached SideChannel result (otherwise it prematurely turns
	// output-available and drops the watchdog out of the tool-execution tier).
	side := NewSideChannel()
	stream := func(yield func(ai.StreamPart) bool) {
		if !yield(ai.StreamPart{Type: "tool-input-start", ID: "dup", ToolName: "Bash"}) {
			return
		}
		if !yield(ai.StreamPart{Type: "tool-call", ToolCallID: "dup", ToolName: "Bash", Input: jsjson.Obj("command", "first")}) {
			return
		}
		// Tool 1 finishes via tool_call_update side channel (and stream result).
		side.Record("thread", "dup", SideChannelResult{Output: "first-out"})
		if !yield(ai.StreamPart{Type: "tool-result", ToolCallID: "dup", Output: "first-out"}) {
			return
		}
		// Tool 2 reuses the same id and waits silently before finishing.
		if !yield(ai.StreamPart{Type: "tool-input-start", ID: "dup", ToolName: "Bash"}) {
			return
		}
		if !yield(ai.StreamPart{Type: "tool-call", ToolCallID: "dup", ToolName: "Bash", Input: jsjson.Obj("command", "second")}) {
			return
		}
		// Later, Tool 2 reports its own result via side channel.
		side.Record("thread", "dup", SideChannelResult{Output: "second-out"})
		yield(ai.StreamPart{Type: "finish"})
	}
	var snaps []ai.UIMessage
	if err := ProcessFullStream(stream, StreamDeps{ThreadID: "thread", SideChannel: side}, func(m ai.UIMessage) bool {
		snaps = append(snaps, m)
		return true
	}); err != nil {
		t.Fatal(err)
	}
	// Snapshots: [0] t1 start, [1] t1 call, [2] t1 result, [3] t2 start, [4] t2 call, [5] finish, [6] final.
	if len(snaps) < 6 {
		t.Fatalf("expected >=6 snapshots, got %d", len(snaps))
	}
	if p := snaps[3].Parts[1]; p.ToolCallID != "dup_dup_1" || p.State != "input-streaming" {
		t.Fatalf("duplicate tool start inherited stale side-channel result: %+v", p)
	}
	if p := snaps[4].Parts[1]; p.ToolCallID != "dup_dup_1" || p.State != "input-available" {
		t.Fatalf("duplicate tool call must stay input-available for tool watchdog: %+v", p)
	}
	last := snaps[len(snaps)-1]
	if p := last.Parts[1]; p.State != "output-available" || p.Output != "second-out" {
		t.Fatalf("duplicate tool did not adopt its own later side-channel result: %+v", p)
	}

	// 2. Across turns, MinSideSeq captured before the turn prevents a reused
	// toolCallId from inheriting the previous turn's cached SideChannel result.
	turn2MinSeq := side.Seq()
	stream2 := func(yield func(ai.StreamPart) bool) {
		if !yield(ai.StreamPart{Type: "tool-input-start", ID: "dup", ToolName: "Bash"}) {
			return
		}
		if !yield(ai.StreamPart{Type: "tool-call", ToolCallID: "dup", ToolName: "Bash", Input: jsjson.Obj("command", "turn2")}) {
			return
		}
		side.Record("thread", "dup", SideChannelResult{Output: "turn2-out"})
		yield(ai.StreamPart{Type: "finish"})
	}
	var snaps2 []ai.UIMessage
	if err := ProcessFullStream(stream2, StreamDeps{ThreadID: "thread", SideChannel: side, MinSideSeq: turn2MinSeq}, func(m ai.UIMessage) bool {
		snaps2 = append(snaps2, m)
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if p := snaps2[0].Parts[0]; p.State != "input-streaming" {
		t.Fatalf("cross-turn tool start inherited prior turn result: %+v", p)
	}
	if p := snaps2[1].Parts[0]; p.State != "input-available" {
		t.Fatalf("cross-turn tool call must stay input-available: %+v", p)
	}
	if p := snaps2[len(snaps2)-1].Parts[0]; p.State != "output-available" || p.Output != "turn2-out" {
		t.Fatalf("cross-turn tool did not adopt fresh result: %+v", p)
	}
}
