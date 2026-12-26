package mobilehost

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestMobileHostHelperProcess is the fake mobile host used by the test: it
// listens on a loopback port, writes host-port beside ALMA_HOST_DB and serves
// /health until killed.
func TestMobileHostHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_MOBILEHOST_HELPER") != "1" {
		return
	}
	portFile := filepath.Join(filepath.Dir(os.Getenv("ALMA_HOST_DB")), "host-port")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		os.Exit(2)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := os.WriteFile(portFile, []byte(strconv.Itoa(port)), 0o644); err != nil {
		os.Exit(3)
	}
	mux := http.NewServeMux()
	dir := filepath.Dir(portFile)
	if err := os.WriteFile(filepath.Join(dir, "owner-token"), []byte("test"), 0600); err != nil {
		os.Exit(4)
	}
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		if os.Getenv("HELPER_BAD_HEALTH") == "1" {
			_, _ = w.Write([]byte(`{"status":"ok","tls":"failed"}`))
			return
		}
		_, _ = w.Write([]byte(`{"status":"ok","upstream":"connected","tls":"ready","version":"1.2.3","deviceId":"test","instanceId":"test-host"}`))
	})
	mux.HandleFunc("/panel/ticket", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer test" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(`{"ticket":"test/one+time"}`))
	})
	mux.HandleFunc("/shutdown", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer test" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_ = os.WriteFile(filepath.Join(dir, "graceful"), []byte("yes"), 0600)
		w.WriteHeader(http.StatusNoContent)
		go func() { time.Sleep(30 * time.Millisecond); os.Exit(0) }()
	})
	server := &http.Server{Handler: mux}
	go func() { _ = server.Serve(ln) }()
	select {}
}

// TestStartStatusAndStop starts a real child process (the test binary itself),
// waits for readiness through /health, and verifies Stop cleans up.
func TestStartStatusAndStop(t *testing.T) {
	dir := t.TempDir()
	h, err := Start(context.Background(), Options{
		BaseURL: "http://127.0.0.1:1",
		DataDir: dir,
		Command: []string{os.Args[0], "-test.run=TestMobileHostHelperProcess"},
		Env:     []string{"GO_WANT_MOBILEHOST_HELPER=1"},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	status := h.Status()
	if status.State != "running" {
		t.Fatalf("state = %q, want running (err=%q)", status.State, status.Error)
	}
	if status.Port <= 0 || !strings.HasPrefix(status.URL, "http://127.0.0.1:") {
		t.Fatalf("unexpected status: %+v", status)
	}
	if got, want := h.PanelURL(), status.URL+"/panel#ticket=test%2Fone%2Btime"; got != want {
		t.Fatalf("PanelURL = %q, want %q", got, want)
	}
	h.Stop()
	if _, err := os.Stat(filepath.Join(dir, "graceful")); err != nil {
		t.Fatal("stop bypassed authenticated graceful shutdown")
	}
	if st := h.Status(); st.State != "stopped" {
		t.Fatalf("state after Stop = %q, want stopped", st.State)
	}
	if _, err := os.Stat(filepath.Join(dir, "host-port")); !os.IsNotExist(err) {
		t.Fatalf("host-port was not removed: %v", err)
	}
}

// TestStartFailsWhenHelperExits verifies a child that exits before readiness
// fails Start instead of hanging.
func TestStartFailsWhenHelperExits(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, err := Start(ctx, Options{
		BaseURL: "http://127.0.0.1:1",
		DataDir: dir,
		Command: []string{os.Args[0], "-test.run=TestMobileHostNoSuchTest"},
	})
	if err == nil {
		t.Fatal("Start succeeded for a process that exits immediately")
	}
}

// TestRestartClearsStaleError verifies a supervised restart clears the last
// exit error once the host is ready again (the settings page must not show a
// stale "exit status ..." beside a running host).
func TestRestartClearsStaleError(t *testing.T) {
	dir := t.TempDir()
	h, err := Start(context.Background(), Options{
		BaseURL:       "http://127.0.0.1:1",
		DataDir:       dir,
		Command:       []string{os.Args[0], "-test.run=TestMobileHostHelperProcess"},
		Env:           []string{"GO_WANT_MOBILEHOST_HELPER=1"},
		RestartDelays: []time.Duration{50 * time.Millisecond},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer h.Stop()
	first := h.Status()
	h.mu.Lock()
	cmd := h.cmd
	h.mu.Unlock()
	if err := cmd.Process.Kill(); err != nil {
		t.Fatalf("kill helper: %v", err)
	}
	deadline := time.Now().Add(10 * time.Second)
	var st Status
	for time.Now().Before(deadline) {
		st = h.Status()
		if st.State == "running" && st.Port != first.Port {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if st.State != "running" || st.Port == first.Port {
		t.Fatalf("host did not restart: %+v (first port %d)", st, first.Port)
	}
	if st.Error != "" {
		t.Fatalf("stale error after restart: %q", st.Error)
	}
}

// TestResolveRejectsMissingScript verifies an explicit missing script fails.
func TestResolveRejectsMissingScript(t *testing.T) {
	t.Setenv("ALMA_MOBILE_HOST_CMD", "")
	t.Setenv("ALMA_MOBILE_HOST_SCRIPT", filepath.Join(t.TempDir(), "missing.js"))
	if _, err := Resolve(); err == nil {
		t.Fatal("Resolve accepted a missing script")
	}
}

func testOptions(t *testing.T) Options {
	t.Helper()
	return Options{
		BaseURL: "http://127.0.0.1:1", DataDir: t.TempDir(),
		Command:       []string{os.Args[0], "-test.run=TestMobileHostHelperProcess"},
		Env:           []string{"GO_WANT_MOBILEHOST_HELPER=1"},
		RestartDelays: []time.Duration{20 * time.Millisecond, 20 * time.Millisecond},
	}
}

func waitStatus(t *testing.T, h *Host, state string) Status {
	t.Helper()
	for deadline := time.Now().Add(8 * time.Second); time.Now().Before(deadline); {
		if st := h.Status(); st.State == state {
			return st
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("waiting for %s, got %+v", state, h.Status())
	return Status{}
}

func TestOptInSurvivesQuitAndDisable(t *testing.T) {
	opts := testOptions(t)
	h := New(opts)
	if err := h.Restore(); err != nil {
		t.Fatal(err)
	}
	if st := h.Status(); st.Enabled || st.State != "stopped" {
		t.Fatal(st)
	}
	if _, err := os.Stat(filepath.Join(opts.DataDir, "host-port")); !os.IsNotExist(err) {
		t.Fatal("unexpected listener")
	}
	if err := h.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	defer h.Stop()
	st := waitStatus(t, h, "running")
	if !st.Enabled || st.Version != "1.2.3" || st.TLS != "ready" || st.Upstream != "connected" {
		t.Fatal(st)
	}
	another := New(opts)
	defer another.Stop()
	if err := another.Restore(); err == nil {
		t.Fatal("second owner of same data dir")
	}
	if raw, _ := os.ReadFile(filepath.Join(opts.DataDir, "host-port")); string(raw) != strconv.Itoa(st.Port) {
		t.Fatal("lost discovery file")
	}
	h.Stop()
	if err := h.Restore(); err == nil {
		t.Fatal("closed host resurrected")
	}
	reopened := New(opts)
	defer reopened.Stop()
	if err := reopened.Restore(); err != nil {
		t.Fatal(err)
	}
	waitStatus(t, reopened, "running")
	if err := reopened.SetEnabled(false); err != nil {
		t.Fatal(err)
	}
	if st := reopened.Status(); st.State != "stopped" || st.Enabled {
		t.Fatal(st)
	}
	check := New(opts)
	defer check.Stop()
	if err := check.Restore(); err != nil || check.Status().Enabled {
		t.Fatalf("restore: %v %+v", err, check.Status())
	}
}

func TestQuitDuringStartupAndBoundedRetry(t *testing.T) {
	opts := testOptions(t)
	opts.Env = append(opts.Env, "HELPER_BAD_HEALTH=1")
	h := New(opts)
	if err := h.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	time.Sleep(250 * time.Millisecond)
	h.Stop()
	if st := h.Status(); st.State != "stopped" || st.Port != 0 {
		t.Fatal(st)
	}
	if _, err := os.Stat(filepath.Join(opts.DataDir, "host-port")); !os.IsNotExist(err) {
		t.Fatal("left a child discovery file")
	}
	opts.Command = []string{os.Args[0], "-test.run=NoSuchMobileHostTest"}
	retry := New(opts)
	defer retry.Stop()
	if err := retry.Restore(); err != nil {
		t.Fatal(err)
	}
	if st := waitStatus(t, retry, "failed"); st.Error == "" || st.Port != 0 {
		t.Fatal(st)
	}
}

func TestProductionResolutionNeverFallsBack(t *testing.T) {
	t.Setenv("ALMA_MOBILE_HOST_CMD", "custom-command")
	t.Setenv("ALMA_MOBILE_HOST_SCRIPT", os.Args[0])
	if _, err := resolveBundle(t.TempDir()); err == nil {
		t.Fatal("missing packaged gateway accepted")
	}
	if _, err := Resolve(); err != nil {
		t.Fatal("development override unavailable")
	}
}
