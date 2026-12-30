package server

import (
	"context"
	"encoding/json"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"

	"github.com/yetone/alma/server-go/internal/completionqueue"
	"github.com/yetone/alma/server-go/internal/routetest"
	"github.com/yetone/alma/server-go/internal/settings"
	"github.com/yetone/alma/server-go/internal/umengpush"
)

func TestCompletionSettingLiveAndProviderScoped(t *testing.T) {
	t.Setenv("ALMA_MOBILE_PUSH_IGNORE_IDLE", "")
	s, db, sent := pushServerWith(t, g37bSchema+completionqueue.SQL["schema"]+`
    CREATE TABLE app_settings (id TEXT PRIMARY KEY, settings_data TEXT NOT NULL, updated_at TEXT);`)
	s.Settings = &settings.Service{DB: s.DB}
	s.Push.Umeng = &umengpush.Sender{Config: &umengpush.Config{AppKey: "fake", AppMasterSecret: "fake"}}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO mobile_push_devices(token,platform,provider,created_at,updated_at) VALUES (?,'android','umeng','x','x')", umengIntegrationToken)
	exec("INSERT INTO chat_threads(id,title) VALUES ('thread','private')")
	exec(`INSERT INTO chat_messages(id,message) VALUES
        ('answer','{"parts":[{"type":"text","text":"secret"}]}'),
        ('tools','{"parts":[{"type":"tool-Bash","state":"output-available"}]}'),
        ('empty','{"parts":[]}'),
        ('silent','{"role":"assistant","parts":[{"type":"text","text":"(no output)"}]}')`)
	notify := func(message, turn string) {
		t.Helper()
		if err := s.notifyStoredReply(context.Background(), db, "thread", message, "", turn); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want int) {
		t.Helper()
		var n int
		if err := db.QueryRow("SELECT count(*) FROM mobile_completion_outbox").Scan(&n); err != nil || n != want {
			t.Fatalf("count=%d want=%d err=%v", n, want, err)
		}
	}
	notify("answer", "default")
	check(0)
	exec(`INSERT INTO app_settings(id,settings_data) VALUES ('default','{"general":{"mobileCompletionPushMode":"always","chatNotifications":false}}')`)
	for _, id := range []string{"answer", "tools", "empty", "missing", "silent", "answer"} {
		notify(id, id)
	}
	notify("answer", "")
	check(2)
	if len(*sent) != 0 {
		t.Fatal("at-desk setting leaked to relay")
	}
	exec(`UPDATE app_settings SET settings_data='{"general":{"mobileCompletionPushMode":"whenAway"}}'`)
	notify("answer", "new")
	check(2)
	t.Setenv("ALMA_MOBILE_PUSH_IGNORE_IDLE", "1")
	notify("answer", "away")
	check(3)
	if len(*sent) != 1 {
		t.Fatal("away relay lost")
	}
}

func TestCompletionPolicyShared(t *testing.T) {
	data, err := os.ReadFile("../../../shared/mobile-completion-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Mode         any
		AtDesk, Send bool
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		if allowCompletion(c.Mode, c.AtDesk) != c.Send {
			t.Errorf("case %+v", c)
		}
	}
}

// Opt-in timings keep machine-specific wall-clock limits out of CI.
func TestCompletionPerformance(t *testing.T) {
	if os.Getenv("ALMA_COMPLETION_PERF") != "1" {
		t.Skip("set ALMA_COMPLETION_PERF=1 to sample local SQLite")
	}
	db := routetest.DB(t, completionqueue.SQL["schema"]+`CREATE TABLE app_settings (id TEXT PRIMARY KEY, settings_data TEXT NOT NULL, updated_at TEXT);
    INSERT INTO app_settings(id,settings_data) VALUES ('default','{"general":{"mobileCompletionPushMode":"always"}}');`)
	s := &Server{db: db}
	s.Settings = &settings.Service{DB: s.DB}
	const n = 1000
	var policy, insert [n]time.Duration
	for i := 0; i < n; i++ {
		start := time.Now()
		if !allowCompletion(s.completionMode(context.Background()), true) {
			t.Fatal("unexpected policy")
		}
		policy[i] = time.Since(start)
		at := time.Now()
		if _, err := db.Exec(completionqueue.SQL["enqueue"], "desktop", "device", "thread", strconv.Itoa(i), at.UnixMilli(), 0); err != nil {
			t.Fatal(err)
		}
		insert[i] = time.Since(at)
	}
	for name, samples := range map[string][]time.Duration{"settings+policy": policy[:], "enqueue": insert[:]} {
		sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
		t.Logf("%s n=%d p95=%s", name, n, samples[949])
	}
}
