package acpsession

import (
	"context"

	"github.com/yetone/alma/server-go/ai/jsjson"
)

// LiveExtMethod sends an ACP extension method to an ALREADY-RUNNING agent session
// owned by this manager for threadID. It never calls GetOrCreate / ConnectClient:
// a read-only or control side-query must not spawn a fresh agent or session.
// sessionId (the live ACP session id of the agent) is filled in when omitted.
func (m *Manager) LiveExtMethod(ctx context.Context, threadID, method string, params *jsjson.Object) (any, bool) {
	if m == nil || threadID == "" || method == "" {
		return nil, false
	}
	for _, info := range m.Info() {
		if info.ThreadID != threadID {
			continue
		}
		s := m.Get(info.ThreadID, info.ProviderID)
		if s == nil {
			continue
		}
		ma, ok := s.Agent.(*ModelAgent)
		if !ok || ma == nil {
			continue
		}
		model := ma.Provider.Model()
		if model == nil {
			continue
		}
		conn := model.Connection()
		if conn == nil {
			continue
		}
		var p *jsjson.Object
		if params != nil {
			p = params.Clone()
		} else {
			p = jsjson.NewObject()
		}
		if sid, _ := p.Get("sessionId"); sid == nil || sid == "" {
			if agentSid := model.SessionID(); agentSid != "" {
				p.Set("sessionId", agentSid)
			}
		}
		res, err := conn.ExtMethod(ctx, method, p)
		if err != nil {
			return jsjson.Obj("error", err.Error()), true
		}
		return res, true
	}
	return nil, false
}
