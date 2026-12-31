package app

// The agent lifecycle contract's client half (shared/lib/agentLifecycle.ts):
// the server reports an agent's failure by code beside its own text, and this
// table words each code and says what the error card offers, so a user reads
// "The agent didn't start — it was started again for you" rather than
// "Agent permissions changed" or a sentence in another language.
// agent_error_codes_test.go reads the shared file, so a code added there
// without a row here fails the test.

import (
	"strconv"

	"github.com/yetone/alma/desktop-native/internal/i18n"
)

// agentErrorUI is one code's card: the title, the hint under it, and where
// the card's action leads. An empty action keeps the plain Retry.
type agentErrorUI struct {
	titleKey, title string
	hintKey, hint  string
	// settings: the fix is in Settings (the agent is not installed, or the
	// thread's agent is gone); retry would change nothing.
	settings bool
	// neverRetry: nothing a retry can do, and no settings page either.
	neverRetry bool
}

var agentErrorCodes = map[string]agentErrorUI{
	"AGENT_START_FAILED": {
		titleKey: "chat.agentError.startFailed", title: "The agent didn't start",
		hintKey: "chat.agentError.startFailedHint", hint: "It was started again for you and still didn't come up. Retry, or pick another agent in Settings.",
	},
	"AGENT_START_TIMEOUT": {
		titleKey: "chat.agentError.startTimeout", title: "The agent didn't become ready in time",
		hintKey: "chat.agentError.startFailedHint", hint: "It was started again for you and still didn't come up. Retry, or pick another agent in Settings.",
	},
	"AGENT_SESSION_LOST": {
		titleKey: "chat.agentError.sessionLost", title: "The agent's session couldn't be restored",
		hintKey: "chat.agentError.sessionLostHint", hint: "Retry reconnects it. If it keeps failing, the conversation's history is gone on the agent's side: start a new conversation.",
	},
	"AGENT_VERIFY_FAILED": {
		titleKey: "chat.agentError.verifyFailed", title: "The agent's settings don't match this conversation",
		hintKey: "chat.agentError.verifyFailedHint", hint: "Retry reconnects it with the settings this conversation saved.",
	},
	"AGENT_BRIDGE_MISSING": {
		titleKey: "chat.agentError.bridgeMissing", title: "The agent isn't installed on this computer",
		hintKey: "chat.agentError.bridgeMissingHint", hint: "Install it, or pick another agent in Settings.",
		settings: true,
	},
	"AGENT_NOT_CONFIGURED": {
		titleKey: "chat.agentError.notConfigured", title: "This conversation's agent isn't available",
		hintKey: "chat.agentError.notConfiguredHint", hint: "Pick the agent again in Settings.",
		settings: true,
	},
	"GOAL_DISABLED_ON_MOBILE": {
		titleKey: "chat.agentError.goalMobile", title: "Goals are off on the phone",
		hintKey: "chat.agentError.goalMobileHint", hint: "Start the goal from the desktop.",
		neverRetry: true,
	},
}

// agentErrorUIOf is the code's row, or false for an error that carries none.
func agentErrorUIOf(code string) (agentErrorUI, bool) {
	row, ok := agentErrorCodes[code]
	return row, ok && code != ""
}

// agentErrorTitle is the error card's title for a coded agent failure.
func agentErrorTitle(code string) string {
	row, ok := agentErrorUIOf(code)
	if !ok {
		return ""
	}
	return i18n.T(row.titleKey, row.title)
}

// agentErrorHint is the line under it, noting how many starts were tried once
// more than one was.
func agentErrorHint(code string, attempts int) string {
	row, ok := agentErrorUIOf(code)
	if !ok {
		return ""
	}
	hint := i18n.T(row.hintKey, row.hint)
	if attempts > 1 {
		hint = i18n.T("chat.agentError.attempts", "Tried {{count}} times.", "count", strconv.Itoa(attempts)) + " " + hint
	}
	return hint
}
