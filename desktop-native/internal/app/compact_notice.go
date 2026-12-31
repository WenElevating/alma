package app

// A manual compaction on a thread whose agent keeps its own history (an ACP
// agent in native mode). The server compacts such a thread in the agent or
// not at all (zcode-native-compact.ts): while the agent works it answers
// `busy`, and when no bridge holds the session and none can load it,
// `native_unavailable`. Both are said here, at once and in the user's
// language, instead of a request that waits or a sentence from the server.

import "github.com/yetone/alma/desktop-native/internal/i18n"

// cmpCompactBusy reports whether a manual compact on key would only be
// refused: the thread's agent is working a turn.
func (a *App) cmpCompactBusy(key string) bool {
	return key != "" && a.generating[key] && a.tkACPProvider(key) != ""
}

// cmpCompactBusyNotice is that refusal's words.
func cmpCompactBusyNotice() string {
	return i18n.T("chat.compact.busy", "The agent is still working. Compact again when it finishes.")
}

// cmpCompactRefusal words a refusal the server answered by code; "" when its
// own text will do (nothing to compact, an older server).
func cmpCompactRefusal(code string) string {
	switch code {
	case "busy":
		return cmpCompactBusyNotice()
	case "native_unavailable":
		return i18n.T("chat.compact.agentNotRunning", "The agent isn't running and its session couldn't be loaded. Send it a message first.")
	}
	return ""
}
