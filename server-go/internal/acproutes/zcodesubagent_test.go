package acproutes

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	_ "github.com/ncruces/go-sqlite3/driver"

	"github.com/yetone/alma/server-go/internal/acpsession"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/routetest"
)

func TestZcodeSubagentRunFallsBackWhenClaudeTranscriptMissing(t *testing.T) {
	home := t.TempDir()
	agentDir := filepath.Join(home, ".zcode", "cli", "agents", "sess_parent1", "agent_abc")
	writeFile(t, filepath.Join(agentDir, "metadata.json"),
		`{"agentId":"agent_abc","childSessionId":"sess_subagent_agent_abc","parentSessionId":"sess_parent1","parentToolUseId":"call_agent_1","profileId":"Explore","status":"completed"}`)

	dbPath := filepath.Join(home, ".zcode", "cli", "db", "db.sqlite")
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
INSERT INTO message (id, session_id, time_created, data) VALUES
  ('m1', 'sess_subagent_agent_abc', 1, '{"role":"user"}'),
  ('m2', 'sess_subagent_agent_abc', 2, '{"role":"assistant"}'),
  ('m3', 'sess_subagent_agent_abc', 3, '{"role":"assistant"}');
INSERT INTO part (id, message_id, time_created, data) VALUES
  ('p1', 'm1', 1, '{"type":"text","text":"任务 prompt"}'),
  ('p2', 'm2', 1, '{"type":"tool","callID":"c1","tool":"Grep","state":{"status":"completed","input":{"pattern":"log"},"output":"found"}}'),
  ('p3', 'm3', 1, '{"type":"text","text":"最终结论"}');
`)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()

	s := &Service{Host: acpsession.Host{Home: home}}
	reg := router.New("")
	s.Register(reg)

	got := jsonx.MarshalString(routetest.Obj(t, reg, http.MethodGet, "/api/acp/subagents/call_agent_1", "", http.StatusOK))
	var out struct {
		Found    bool             `json:"found"`
		Finished bool             `json:"finished"`
		Parts    []map[string]any `json:"parts"`
	}
	if err := json.Unmarshal([]byte(got), &out); err != nil {
		t.Fatal(err)
	}
	if !out.Found || !out.Finished {
		t.Fatalf("expected found+finished, got %s", got)
	}
	if len(out.Parts) != 2 {
		t.Fatalf("expected 2 parts (tool + final text, user prompt excluded), got %d: %s", len(out.Parts), got)
	}
	if out.Parts[0]["toolName"] != "Grep" || out.Parts[0]["state"] != "output-available" || out.Parts[0]["output"] != "found" {
		t.Fatalf("unexpected tool part: %#v", out.Parts[0])
	}
	if out.Parts[1]["text"] != "最终结论" {
		t.Fatalf("unexpected text part: %#v", out.Parts[1])
	}

	missing := routetest.Obj(t, reg, http.MethodGet, "/api/acp/subagents/call_unknown", "", http.StatusOK)
	if missing.Val("found") != false {
		t.Fatalf("expected found:false for unknown id, got %v", missing)
	}
}
