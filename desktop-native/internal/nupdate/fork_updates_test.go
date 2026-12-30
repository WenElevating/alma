package nupdate

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"
)

// Do not let a regression test contact the upstream release service.
type unexpectedUpdateRequest struct{ calls int }

func (r *unexpectedUpdateRequest) RoundTrip(*http.Request) (*http.Response, error) {
	r.calls++
	return nil, errors.New("unexpected desktop update request")
}

func TestForkRejectsOfficialDesktopUpdates(t *testing.T) {
	t.Setenv("ALMA_UPDATE_URL", "")
	root := t.TempDir()
	_, exe := fakeApp(t, root, "1.0.0")
	must(t, os.WriteFile(filepath.Join(root, ConfigFile), []byte(ConfigText(DefaultURL, DefaultChannel)), 0600))
	c, err := Load(root, exe, "1.0.0")
	must(t, err)
	transport := &unexpectedUpdateRequest{}
	u := &Updater{Config: c, Client: &http.Client{Transport: transport}, CacheDir: t.TempDir()}
	for _, feed := range []string{DefaultURL, "https://UPDATES.ALMA.NOW.:443/other/"} {
		c.URL = feed
		if c.Enabled() {
			t.Error("official desktop updates still enabled")
		}
		if _, err := u.Check(context.Background()); !errors.Is(err, errOfficialUpdatesDisabled) {
			t.Errorf("unexpected check result: %v", err)
		}
		if err := u.Prewarm(context.Background()); err != nil {
			t.Errorf("prewarm should be idle: %v", err)
		}
		offered := &Update{u: u, Version: "2.0.0", URL: "https://example.test/desktop.zip"}
		if err := offered.Install(context.Background(), nil); !errors.Is(err, errOfficialUpdatesDisabled) {
			t.Errorf("unexpected result for stale official offer: %v", err)
		}
	}
	// Explicit deployments with their own source remain independent of the fork policy.
	c.URL = "https://updates.alma.now.example.test/"
	if !c.Enabled() {
		t.Errorf("private feed disabled: %s", c.DisabledReason())
	}
	offered := &Update{u: u, Version: "2.0.0", URL: DefaultURL + "desktop.zip"}
	if err := offered.Install(context.Background(), nil); !errors.Is(err, errOfficialUpdatesDisabled) {
		t.Errorf("unexpected result for official binary on a private feed: %v", err)
	}
	if transport.calls != 0 || u.Staged() {
		t.Fatalf("unexpected HTTP requests %d, staged %v", transport.calls, u.Staged())
	}
}
