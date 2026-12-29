package acproutes

// ZCode subagent runs (read-only from ~/.zcode/cli/agents + ZCode's db.sqlite).
//
// `/api/acp/subagents/:toolUseId` predates ZCode and only reads Claude Code's
// ~/.claude/projects transcript. ZCode's Agent tool writes no JSONL per subagent
// there: its run metadata lives in
//   ~/.zcode/cli/agents/<parentSessionId>/<agentId>/metadata.json
// (parentToolUseId = the parent Agent tool call id) and its messages/tools live in
// ZCode's own SQLite (`message` / `part` tables for `childSessionId`).
// This reader opens that database strictly read-only and folds the same
// SubagentRunPart shape `readSubagentRun` returns, so desktop MyGo Task cards and
// any client on `/api/acp/subagents/:toolUseId` can read ZCode subagents too.

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	_ "github.com/ncruces/go-sqlite3/driver"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

const zcodeMaxSteps = 300

type zcodeMeta struct {
	AgentID         string `json:"agentId"`
	ChildSessionID  string `json:"childSessionId"`
	ParentSessionID string `json:"parentSessionId"`
	ParentToolUseID string `json:"parentToolUseId"`
	ProfileID       string `json:"profileId"`
	Status          string `json:"status"`
}

func zcodeTerminalStatus(s string) bool {
	switch s {
	case "completed", "failed", "stopped", "killed", "cancelled":
		return true
	default:
		return false
	}
}

// findZcodeSubagentMeta scans recent agent folders for metadata.json naming toolUseID.
func findZcodeSubagentMeta(home string, toolUseID string, sinceMs float64) *zcodeMeta {
	if !toolUseIDRe.MatchString(toolUseID) {
		return nil
	}
	agentsRoot := filepath.Join(home, ".zcode", "cli", "agents")
	parents, err := os.ReadDir(agentsRoot)
	if err != nil {
		return nil
	}
	floor := sinceMs - 60_000
	var metas []string
	for _, p := range parents {
		if !p.IsDir() {
			continue
		}
		pdir := filepath.Join(agentsRoot, p.Name())
		agents, err := os.ReadDir(pdir)
		if err != nil {
			continue
		}
		for _, a := range agents {
			if !a.IsDir() || !strings.HasPrefix(a.Name(), "agent_") {
				continue
			}
			mp := filepath.Join(pdir, a.Name(), "metadata.json")
			st, err := os.Stat(mp)
			if err != nil {
				continue
			}
			mod := float64(st.ModTime().UnixNano()) / 1e6
			if floor > 0 && mod < floor {
				continue
			}
			metas = append(metas, mp)
		}
	}
	sort.Strings(metas)
	for _, mp := range metas {
		b, err := os.ReadFile(mp)
		if err != nil {
			continue
		}
		var m zcodeMeta
		if json.Unmarshal(b, &m) != nil || m.AgentID == "" {
			continue
		}
		if m.ParentToolUseID == toolUseID {
			return &m
		}
	}
	return nil
}

// readZcodeRun reads a ZCode subagent's transcript from ZCode's sqlite.
func readZcodeRun(home string, m *zcodeMeta) (Run, bool) {
	childSid := m.ChildSessionID
	if childSid == "" {
		childSid = "sess_subagent_" + m.AgentID
	}
	dbPath := filepath.Join(home, ".zcode", "cli", "db", "db.sqlite")
	if _, err := os.Stat(dbPath); err != nil {
		return Run{}, false
	}
	db, err := sql.Open("sqlite3", "file:"+filepath.ToSlash(dbPath)+"?mode=ro")
	if err != nil {
		return Run{}, false
	}
	defer db.Close()
	// Serialize readers on this handle; each query uses prepared parameters and read-only mode=ro.
	db.SetMaxOpenConns(1)

	rows, err := db.Query("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, rowid ASC LIMIT 500", childSid)
	if err != nil {
		return Run{}, false
	}
	type rawMsg struct {
		id   string
		info map[string]any
	}
	var msgs []rawMsg
	for rows.Next() {
		var id, data string
		if rows.Scan(&id, &data) != nil {
			continue
		}
		var info map[string]any
		if json.Unmarshal([]byte(data), &info) != nil {
			continue
		}
		msgs = append(msgs, rawMsg{id: id, info: info})
	}
	rows.Close()

	parts := make([]*jsonx.Object, 0)
	toolIdx := map[string]int{}
	var lastText string
	changedInScan := 0
	for _, m := range msgs {
		if m.info["role"] != "assistant" {
			continue
		}
		prows, err := db.Query("SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC, rowid ASC", m.id)
		if err != nil {
			continue
		}
		var rawParts []map[string]any
		for prows.Next() {
			var pd string
			if prows.Scan(&pd) == nil {
				var p map[string]any
				if json.Unmarshal([]byte(pd), &p) == nil {
					rawParts = append(rawParts, p)
				}
			}
		}
		prows.Close()
		var textPieces []string
		for _, p := range rawParts {
			typ, _ := p["type"].(string)
			switch typ {
			case "text":
				text, _ := p["text"].(string)
				trimmed := strings.TrimSpace(text)
				if trimmed == "" || isZcodeReceipt(trimmed) || strings.HasPrefix(trimmed, "<task-notification>") {
					continue
				}
				textPieces = append(textPieces, trimmed)
				if len(parts) < zcodeMaxSteps {
					tp := jsonx.NewObject()
					tp.Set("type", "text")
					tp.Set("text", trimmed)
					parts = append(parts, tp)
				}
			case "reasoning":
				text, _ := p["text"].(string)
				trimmed := strings.TrimSpace(text)
				if trimmed == "" || len(parts) >= zcodeMaxSteps {
					continue
				}
				rp := jsonx.NewObject()
				rp.Set("type", "reasoning")
				rp.Set("text", trimmed)
				parts = append(parts, rp)
			case "tool":
				callID, _ := p["callID"].(string)
				name, _ := p["tool"].(string)
				state, _ := p["state"].(map[string]any)
				st, _ := state["status"].(string)
				input := state["input"]
				if input == nil {
					input = map[string]any{}
				}
				if idx, ok := toolIdx[callID]; ok && callID != "" {
					// Update existing tool part in place.
					existing := parts[idx]
					existing.Set("state", zcodeToolState(st))
					if st == "completed" {
						out, _ := state["output"].(string)
						existing.Set("output", clipRun(out))
						existing.Delete("errorText")
					} else if st == "error" {
						errText, _ := state["error"].(string)
						existing.Set("state", "output-error")
						existing.Set("errorText", clipRun(errText))
					}
					continue
				}
				if len(parts) >= zcodeMaxSteps {
					continue
				}
				if callID != "" {
					toolIdx[callID] = len(parts)
				}
				part := jsonx.NewObject()
				part.Set("type", "dynamic-tool")
				part.Set("toolName", name)
				part.Set("toolCallId", callID)
				part.Set("state", zcodeToolState(st))
				part.Set("input", input)
				if st == "completed" {
					out, _ := state["output"].(string)
					part.Set("output", clipRun(out))
				} else if st == "error" {
					errText, _ := state["error"].(string)
					part.Set("state", "output-error")
					part.Set("errorText", clipRun(errText))
				}
				parts = append(parts, part)
				changedInScan++
			}
		}
		if len(textPieces) > 0 {
			lastText = strings.Join(textPieces, "\n\n")
		}
	}
	_ = changedInScan

	finished := zcodeTerminalStatus(m.Status)
	if lastText != "" && finished {
		// Drop the trailing text part only if an earlier identical text is absent?
		// Keep transcript faithful; desktop tkTaskBlock filters duplicate result itself when needed.
	}
	return Run{Found: true, Finished: finished, Parts: parts}, true
}

func zcodeToolState(st string) string {
	switch st {
	case "completed":
		return "output-available"
	case "error":
		return "output-error"
	default:
		return "input-available"
	}
}

func isZcodeReceipt(text string) bool {
	return strings.HasPrefix(text, "Async agent launched") || strings.HasPrefix(text, "Agent started in background")
}

func clipRun(s string) string {
	if len(s) > runOutputChars {
		return s[:runOutputChars] + "\n…"
	}
	return s
}
