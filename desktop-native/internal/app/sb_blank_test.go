package app

import (
	"testing"
	"time"

	"github.com/yetone/alma/desktop-native/internal/api"
)

// A blank thread (the list's blank flag: no message yet, not generating —
// the new-session placeholder a client starts in) stays out of the lists,
// unless it is the chat this window just made (fresh) or the one open now.
func TestBlankThreadHidden(t *testing.T) {
	yes, no := true, false
	a := &App{}
	a.current = "open"
	if !a.blankThreadHidden(api.Thread{ID: "old", Blank: &yes}) {
		t.Fatal("an unopened blank thread is hidden")
	}
	a.current = "main"
	for _, c := range []struct {
		name string
		t    api.Thread
		want bool
	}{
		{"no blank flag (broadcasts, write replies)", api.Thread{ID: "x"}, false},
		{"blank false", api.Thread{ID: "x", Blank: &no}, false},
		{"blank true", api.Thread{ID: "x", Blank: &yes}, true},
		{"blank true, the open chat", api.Thread{ID: "main", Blank: &yes}, false},
	} {
		if got := a.blankThreadHidden(c.t); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
	a.sb.fresh = map[string]bool{"made": true}
	if a.blankThreadHidden(api.Thread{ID: "made", Blank: &yes}) {
		t.Fatal("the fresh chat this window made is shown")
	}
}

// mergeThreadMeta: a write reply or broadcast carries no blank flag, so the
// list's last word is kept; a blank row that is not shown is taken out.
func TestMergeThreadMetaBlank(t *testing.T) {
	yes, no := true, false
	now := time.Now().UTC().Format(time.RFC3339)
	rows := func() []api.Thread {
		return []api.Thread{{ID: "blank", Title: "新会话", WorkspaceID: nil, UpdatedAt: now, Blank: &yes}}
	}
	a := &App{goneThreads: map[string]bool{}, unread: map[string]bool{}, states: map[string]*threadState{}, generating: map[string]bool{}}
	a.current = "main"
	a.threads = rows()
	a.mergeThreadMeta(api.Thread{ID: "blank", Title: "新会话", UpdatedAt: now}) // a broadcast without blank
	if len(a.threads) != 0 {
		t.Fatalf("a blank thread not shown stayed: %+v", a.threads)
	}
	// The fresh chat this window made keeps its row through an update.
	a = &App{goneThreads: map[string]bool{}, unread: map[string]bool{}, states: map[string]*threadState{}, generating: map[string]bool{}}
	a.current, a.sb.fresh = "blank", map[string]bool{"blank": true}
	a.threads = rows()
	a.mergeThreadMeta(api.Thread{ID: "blank", Title: "新会话", UpdatedAt: now})
	if len(a.threads) != 1 || a.threads[0].Blank == nil || !*a.threads[0].Blank {
		t.Fatalf("fresh blank thread: %+v", a.threads)
	}
	// A thread with messages is listed; its blank flag stays what the list said.
	a = &App{goneThreads: map[string]bool{}, unread: map[string]bool{}, states: map[string]*threadState{}, generating: map[string]bool{}}
	a.current = "main"
	a.threads = []api.Thread{{ID: "old", Title: "Chat", UpdatedAt: now, Blank: &no}}
	a.mergeThreadMeta(api.Thread{ID: "old", Title: "Chat", UpdatedAt: now})
	if len(a.threads) != 1 || a.threads[0].Blank == nil || *a.threads[0].Blank {
		t.Fatalf("non-blank thread: %+v", a.threads)
	}
	// A new blank thread the list has not placed: appended now, and the list
	// is asked, since this payload does not say whether it is blank.
	a = &App{goneThreads: map[string]bool{}, unread: map[string]bool{}, states: map[string]*threadState{}, generating: map[string]bool{}}
	a.current = "main"
	a.mergeThreadMeta(api.Thread{ID: "new", Title: "新会话", UpdatedAt: now})
	if len(a.threads) != 1 || a.threads[0].ID != "new" {
		t.Fatalf("new thread: %+v", a.threads)
	}
	a.mergeThreadMeta(api.Thread{ID: "newblank", Title: "新会话", UpdatedAt: now, Blank: &yes})
	if len(a.threads) != 1 {
		t.Fatalf("an explicitly blank thread was listed: %+v", a.threads)
	}
}
