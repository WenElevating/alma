package threadshttp

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/ai"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/mockllm"
	"github.com/yetone/alma/server-go/internal/providers"
	"github.com/yetone/alma/server-go/internal/routetest"
	"github.com/yetone/alma/server-go/internal/toolgen"
	"github.com/yetone/alma/server-go/internal/toolmodel"
)

// The phone creates threads titled 新对话 (older builds 新会话); before this,
// only "New Chat" counted as untitled, so those sessions never received an
// auto title. Every placeholder must be named by the first message, and the
// deterministic fallback must replace them too.
func TestScheduleTitleNamesPlaceholderThreads(t *testing.T) {
	t.Setenv("ALMA_USER_DATA_DIR", t.TempDir())
	t.Setenv("ALMA_PLUGINS_DIR", t.TempDir())
	toolmodel.SetPluginsEmpty(func() bool { return true })
	t.Cleanup(func() { toolmodel.SetPluginsEmpty(nil) })

	db := routetest.DB(t, schema+`
CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, models TEXT NOT NULL DEFAULT '[]',
 available_models TEXT NOT NULL DEFAULT '[]', api_key TEXT NOT NULL, base_url TEXT, api_version TEXT, is_response_api INTEGER,
 use_max_completion_tokens INTEGER, custom_headers TEXT, enabled INTEGER NOT NULL DEFAULT 1, acp_args TEXT,
 acp_mcp_server_ids TEXT, acp_model_mapping TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`)
	llm := mockllm.New()
	t.Cleanup(llm.Close)
	exec(t, db, `INSERT INTO providers (id, name, type, api_key, base_url, created_at, updated_at) VALUES ('p1', 'P1', 'custom', 'k1', ?, 'c', 'u')`, llm.URL+"/v1")
	exec(t, db, `INSERT OR REPLACE INTO app_settings (id, settings_data) VALUES ('default', '{"toolModel":{"model":"p1:fast"}}')`)

	var sent []string
	dbf := func() *sql.DB { return db }
	s := &Service{DB: dbf, ThreadSync: func(_ context.Context, typ string, data any) error {
		sent = append(sent, typ+" "+string(jsonx.Marshal(data)))
		return nil
	}}
	s.Titles = &Titles{
		Gen: &toolgen.Service{DB: dbf, Net: &providers.Streamer{DB: dbf},
			Internal: ai.Internal{RetrySleep: func(context.Context, time.Duration) error { return nil }}},
	}

	waitIdle := func(id string) {
		t.Helper()
		for i := 0; i < 500; i++ {
			s.Titles.mu.Lock()
			busy := s.Titles.inFlight[id]
			s.Titles.mu.Unlock()
			if !busy {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("the title generation never finished")
	}
	row := func(id string) (string, *jsonx.Object) {
		t.Helper()
		var title, raw string
		if err := db.QueryRow(`SELECT title, metadata FROM chat_threads WHERE id = ?`, id).Scan(&title, &raw); err != nil {
			t.Fatal(err)
		}
		v, _ := jsonx.Parse([]byte(raw))
		meta, _ := jsonx.AsObject(v)
		return title, meta
	}

	llm.SetDefault(mockllm.Reply{Text: "ZCode 会话标题"})
	for i, placeholder := range []string{"新对话", "新会话", "New Chat"} {
		id := fmt.Sprintf("t%d", i)
		exec(t, db, `INSERT INTO chat_threads (id, title, metadata, created_at, updated_at) VALUES (?, ?, '{}', 'c', 'u')`, id, placeholder)
		msg := fmt.Sprintf(`{"id":"%s-u1","role":"user","parts":[{"type":"text","text":"为什么 zcode 的新会话没有标题？"}]}`, id)
		v, err := jsonx.Parse([]byte(msg))
		if err != nil {
			t.Fatal(err)
		}
		if reason := s.ScheduleSendTitle(t.Context(), id, v); reason != "" {
			t.Fatalf("%s: schedule reason %q", placeholder, reason)
		}
		waitIdle(id)
		title, meta := row(id)
		if title != "ZCode 会话标题" || meta.Val("autoTitle") != "ZCode 会话标题" {
			t.Fatalf("%s: title %q, metadata %s", placeholder, title, jsonx.Marshal(meta))
		}
	}
	if !strings.Contains(strings.Join(sent, "\n"), "title_generated") {
		t.Fatalf("no title_generated broadcast: %q", sent)
	}

	// The fallback path (no model title) must also name a placeholder thread,
	// and still leave a person's title alone.
	exec(t, db, `INSERT INTO chat_threads (id, title, metadata, created_at, updated_at) VALUES ('fb', '新对话', '{}', 'c', 'u')`)
	if !s.writeFallbackTitle(t.Context(), db, "fb", "首条消息") {
		t.Fatal("fallback did not name a 新对话 thread")
	}
	if title, _ := row("fb"); title != "首条消息" {
		t.Fatalf("fallback title = %q", title)
	}
	exec(t, db, `INSERT INTO chat_threads (id, title, metadata, created_at, updated_at) VALUES ('named', '我的名字', '{}', 'c', 'u')`)
	if s.writeFallbackTitle(t.Context(), db, "named", "首条消息") {
		t.Fatal("fallback replaced a real title")
	}
	if title, _ := row("named"); title != "我的名字" {
		t.Fatalf("real title changed to %q", title)
	}
}
