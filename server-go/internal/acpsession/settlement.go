package acpsession

import (
	"strings"
	"sync"

	"github.com/yetone/alma/server-go/ai"
	"github.com/yetone/alma/server-go/ai/acp"
	"github.com/yetone/alma/server-go/ai/jsjson"
	"github.com/yetone/alma/server-go/internal/lazyre"
)

// toolPartSettlement.ts: what a tool part becomes when its turn ends without
// a result, and the results ACP agents report only through tool_call_update.

// NoToolResultRecorded is NO_TOOL_RESULT_RECORDED.
const NoToolResultRecorded = "No result was recorded for this tool call (the turn ended before its output reached Alma)."

// IsRegistrationError identifies the SDK's missing ACP wrapper, never an
// unavailable ordinary tool. The agent may still report its actual result.
func IsRegistrationError(text string) bool {
	return strings.HasPrefix(strings.TrimPrefix(text, "AI_NoSuchToolError: "), "Model tried to call unavailable tool '"+acp.AgentDynamicToolName+"'.")
}

// KeepToolFailure prevents a late success from reversing a real failure.
func KeepToolFailure(state, text string) bool {
	return state == "permission-denied" || (state == "output-error" && text != NoToolResultRecorded && !IsRegistrationError(text))
}

const maxSideChannelResults = 2000

// SideChannelResult is a result reported through tool_call_update.
type SideChannelResult struct {
	Output           any
	IsError          bool
	Denied           bool
	ApprovalDecision *jsjson.Object
}

type sideEntry struct {
	res SideChannelResult
	seq uint64
}

// Each agent may number calls from "1". A sequence fence alone cannot
// distinguish overlapping turns in different threads.
type sideKey struct{ threadID, callID string }

// SideChannel is the bounded store of those results (LRU by insertion).
type SideChannel struct {
	mu    sync.Mutex
	seq   uint64
	order []sideKey
	m     map[sideKey]sideEntry
}

// NewSideChannel returns an empty store.
func NewSideChannel() *SideChannel { return &SideChannel{m: map[sideKey]sideEntry{}} }

var dupSuffixRE = lazyre.New(`_dup_\d+$`)

// Seq returns the current monotonic write sequence number.
func (c *SideChannel) Seq() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.seq
}

// Record is recordSideChannelToolResult.
func (c *SideChannel) Record(threadID, toolCallID string, r SideChannelResult) bool {
	if toolCallID == "" {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	key := sideKey{threadID, toolCallID}
	// A denied call can immediately produce another failed/completed
	// notification, before the first decision has reached the stored row.
	if prev, ok := c.m[key]; ok && (prev.res.Denied || (prev.res.IsError && !r.IsError)) {
		return false
	}
	c.seq++
	if _, ok := c.m[key]; ok {
		for i, k := range c.order {
			if k == key {
				c.order = append(c.order[:i], c.order[i+1:]...)
				break
			}
		}
	}
	c.m[key] = sideEntry{res: r, seq: c.seq}
	c.order = append(c.order, key)
	for len(c.order) > maxSideChannelResults {
		delete(c.m, c.order[0])
		c.order = c.order[1:]
	}
	return true
}

// Delete removes any stale cached result for toolCallID (and its base id when
// suffixed) so a reused ACP tool call id never inherits a previous run's output.
func (c *SideChannel) Delete(threadID, toolCallID string) {
	if toolCallID == "" {
		return
	}
	base := dupSuffixRE.ReplaceAllString(toolCallID, "")
	c.mu.Lock()
	defer c.mu.Unlock()
	remove := func(id sideKey) {
		if _, ok := c.m[id]; !ok {
			return
		}
		delete(c.m, id)
		for i, k := range c.order {
			if k == id {
				c.order = append(c.order[:i], c.order[i+1:]...)
				break
			}
		}
	}
	remove(sideKey{threadID, toolCallID})
	if base != toolCallID {
		remove(sideKey{threadID, base})
	}
}

// Get is getSideChannelToolResult: the id, else its _dup_N base.
func (c *SideChannel) Get(threadID, toolCallID string) (SideChannelResult, bool) {
	return c.GetSince(threadID, toolCallID, 0)
}

// GetSince returns a recorded result only if it was written strictly after minSeq.
func (c *SideChannel) GetSince(threadID, toolCallID string, minSeq uint64) (SideChannelResult, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.m[sideKey{threadID, toolCallID}]; ok && e.seq > minSeq {
		return e.res, true
	}
	base := dupSuffixRE.ReplaceAllString(toolCallID, "")
	if base != toolCallID {
		if e, ok := c.m[sideKey{threadID, base}]; ok && e.seq > minSeq {
			return e.res, true
		}
	}
	return SideChannelResult{}, false
}

// BeginAttempt allows ID reuse without removing other threads' live results.
func (c *SideChannel) BeginAttempt(threadID string) uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	keep := c.order[:0]
	for _, key := range c.order {
		if key.threadID == threadID {
			delete(c.m, key)
		} else {
			keep = append(keep, key)
		}
	}
	clear(c.order[len(keep):])
	c.order = keep
	return c.seq
}

// IsUnfinishedToolState: input-streaming or input-available.
func IsUnfinishedToolState(s string) bool { return s == "input-streaming" || s == "input-available" }

func hasOutput(v any) bool {
	if v == nil || jsjson.IsUndefined(v) || v == ai.JSNull {
		return false
	}
	s, isStr := v.(string)
	return !isStr || s != ""
}

// Settled is a settled part's state, output (nil = dropped) and error text.
type Settled struct {
	State     string
	Output    any
	ErrorText string
}

// SettleUnfinishedToolPart is settleUnfinishedToolPart over a part's state
// and output; a finished part comes back as it is.
func SettleUnfinishedToolPart(state string, output any, side *SideChannelResult) Settled {
	if !IsUnfinishedToolState(state) {
		return Settled{State: state, Output: output}
	}
	if side != nil {
		if side.Denied {
			reason, ok := side.Output.(string)
			if !ok {
				reason = "Permission denied"
			}
			return Settled{State: "permission-denied", ErrorText: "Permission denied (" + reason + ")"}
		}
		if side.IsError {
			text, _ := side.Output.(string)
			if text == "" {
				text = "Tool execution failed"
			}
			return Settled{State: "output-error", Output: output, ErrorText: text}
		}
		out := side.Output
		if out == nil || jsjson.IsUndefined(out) {
			out = ""
		}
		return Settled{State: "output-available", Output: out}
	}
	if hasOutput(output) {
		return Settled{State: "output-available", Output: output}
	}
	return Settled{State: "output-error", ErrorText: NoToolResultRecorded}
}
