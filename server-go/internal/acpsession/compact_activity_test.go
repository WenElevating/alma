package acpsession

import (
	"testing"
)

func TestSessionActivityHookFiresOnAnyUpdate(t *testing.T) {
	r := newUpdRig(t)
	got := []string{}
	r.h.OnSessionActivity = func(threadID string) { got = append(got, threadID) }
	r.m.observeUpdate(r.s, r.h, jobj(t, `{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Compacting..."}}}`))
	r.m.observeUpdate(r.s, r.h, jobj(t, `{"sessionId":"s1","update":{"sessionUpdate":"session_info_update"}}`))
	if len(got) != 2 || got[0] != "req-th" || got[1] != "req-th" {
		t.Fatalf("OnSessionActivity calls = %v, want two req-th", got)
	}
}
