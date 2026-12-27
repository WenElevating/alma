package fsbrowse

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/router"
	"github.com/yetone/alma/server-go/internal/routetest"
)

// browseHome is a registry on Register in a temp home: winHome's on Windows,
// HOME elsewhere.
func browseHome(t *testing.T) (*router.Registry, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		return winHome(t)
	}
	home := t.TempDir()
	home, _ = filepath.EvalSymlinks(home)
	t.Setenv("HOME", home)
	reg := router.New("")
	Register(reg)
	return reg, home
}

// A folder holding a name outside printable ASCII, or a digit run too long
// for numericKey, is listed in Go in the loose order whether Node is idle
// or running: handed to Node for ICU's exact order (G441's rule while it
// ran), each folder the user opened was a fresh Go → Node connection, the
// proxy's idle ones being dropped after 4 s.
func TestBrowseLooseNamesWithNodeUp(t *testing.T) {
	reg, home := browseHome(t)
	dir := filepath.Join(home, "pick")
	for _, d := range []string{"文档", "b", "A", "écrit", "x" + "123456789012345678901234567890"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	q := "/api/fs/browse?path=" + url.QueryEscape(dir)
	o := routetest.Obj(t, reg, "GET", q, "", 200)
	if got := names(o.Val("entries")); got != "A,b,écrit,x123456789012345678901234567890,文档" {
		t.Fatalf("entries %s", got)
	}
}

// Printable ASCII keeps Node's exact order (TestCollatorMatchesNode): the
// loose order is only the fallback. What still goes to Node is what it
// always was: a query qs folds into an object, and the kill switch.
func TestBrowseExactOrderForASCII(t *testing.T) {
	reg, home := browseHome(t)
	for _, d := range []string{"b10", "b9", "B2", "a-dir", "a_dir"} {
		if err := os.MkdirAll(filepath.Join(home, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if got := names(routetest.Obj(t, reg, "GET", "/api/fs/browse", "", 200).Val("entries")); got != "a_dir,a-dir,B2,b9,b10" {
		t.Fatalf("entries %s", got)
	}
	if _, err := routetest.Do(t, reg, "GET", "/api/fs/browse?path[a]=x", ""); !errors.Is(err, httpx.ErrDefer) {
		t.Fatalf("path[a]=x: %v", err)
	}
}
