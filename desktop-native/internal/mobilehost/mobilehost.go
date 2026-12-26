// Package mobilehost starts and supervises the Alma mobile host sidecar
// (`alma-host.js`), which serves the mobile.v1 Control API for
// the dsh-mobile app and talks to this computer's Alma API.
//
// The desktop app owns the process: it is started after the Alma backend is
// healthy, restarted with backoff when it exits unexpectedly, and stopped on
// quit. On Windows it runs in a job object that kills it when Alma exits.
package mobilehost

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/yetone/alma/desktop-native/internal/sidecar"
)

// Launch is how to start the mobile host process.
type Launch struct {
	// Name is the executable (bundled Node or node on PATH).
	Name string
	// Args are the arguments after Name (the alma-host.js path).
	Args []string
	// Env is added to the process environment.
	Env []string
	// Source says where the launch came from, for logs and tests.
	Source  string
	Version string
}

// Options says how Start launches the host.
type Options struct {
	// BaseURL is the Alma backend's loopback URL (http://127.0.0.1:<port>).
	BaseURL  string
	Packaged bool
	// DataDir holds host.db, host-port, owner-token and logs.
	DataDir string
	// Output receives the child's stdout and stderr (default: os.Stderr).
	Output io.Writer
	// Env is added to the child's environment after everything else.
	Env []string
	// Command overrides Resolve (tests).
	Command []string
	// RestartDelays overrides the supervision backoff (tests).
	RestartDelays []time.Duration
}

// Status is a snapshot of the mobile host's state for the settings page.
type Status struct {
	Enabled bool
	Health
	// State is "starting", "running", "stopped" or "failed".
	State string
	// Port is the host's loopback port when running.
	Port int
	// URL is the host's loopback base URL when running.
	URL string
	// Error is the last launch/supervision error, if any.
	Error string
}

// Host is a running (or stopped) mobile host.
type Host struct {
	opts   Options
	launch Launch
	client *http.Client

	mu      sync.Mutex
	cmd     *exec.Cmd
	health  Health
	port    int
	state   string
	lastErr string
	enabled bool
	op      sync.Mutex
	closed  bool
	cancel  context.CancelFunc
	done    chan struct{}
}

// Resolve uses explicit development overrides, then Alma's own gateway build.
// Packaged desktops only use resolveBundle, never a neighboring checkout.
func Resolve() (*Launch, error) {
	if v := strings.TrimSpace(os.Getenv("ALMA_MOBILE_HOST_CMD")); v != "" {
		f := strings.Fields(v)
		return &Launch{Name: f[0], Args: f[1:], Source: "ALMA_MOBILE_HOST_CMD"}, nil
	}
	if v := strings.TrimSpace(os.Getenv("ALMA_MOBILE_HOST_SCRIPT")); v != "" {
		if !isFile(v) {
			return nil, fmt.Errorf("ALMA_MOBILE_HOST_SCRIPT is not a file: %s", v)
		}
		return &Launch{Name: "node", Args: []string{v}, Source: "ALMA_MOBILE_HOST_SCRIPT"}, nil
	}
	for _, start := range searchRoots() {
		for d := start; ; d = filepath.Dir(d) {
			script := filepath.Join(d, "mobile-gateway", "dist", "lib", "alma-host.js")
			if isFile(script) {
				return &Launch{Name: "node", Args: []string{script}, Source: "dev: " + script}, nil
			}
			if filepath.Dir(d) == d {
				break
			}
		}
	}
	return nil, errors.New("no mobile host found: run pnpm build:gateway in Alma, set ALMA_MOBILE_HOST_CMD/ALMA_MOBILE_HOST_SCRIPT, or install the packaged app")
}

// searchRoots are the directories Resolve walks up from.
func searchRoots() []string {
	var roots []string
	if wd, err := os.Getwd(); err == nil {
		roots = append(roots, wd)
	}
	if exe, err := os.Executable(); err == nil {
		roots = append(roots, filepath.Dir(exe))
	}
	return roots
}

func isFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func resolveBundle(dir string) (*Launch, error) {
	node := filepath.Join(dir, "runtime", "alma-server")
	if runtime.GOOS == "windows" {
		node += ".exe"
	}
	root := filepath.Join(dir, "mobile-host")
	script := filepath.Join(root, "lib", "alma-host.js")
	if !isFile(node) || !isFile(script) {
		return nil, errors.New("mobile host: incomplete bundled runtime")
	}
	data, err := os.ReadFile(filepath.Join(root, "manifest.json"))
	var manifest struct{ Schema, Version string }
	if err != nil || json.Unmarshal(data, &manifest) != nil || manifest.Schema != "alma-mobile-gateway/v1" || manifest.Version == "" {
		return nil, errors.New("mobile host: invalid bundle manifest")
	}
	return &Launch{Name: node, Args: []string{script}, Version: manifest.Version, Source: "bundle"}, nil
}

type Health struct {
	Status     string
	Upstream   string
	TLS        string
	Version    string
	InstanceID string
	DeviceID   string
}

// New creates a stopped supervisor. Restore reads only the explicit v2 opt-in.
// op serializes user actions with shutdown. Only supervise owns a child or job.
// Start explicitly opts in and waits for the first ready response.
func Start(ctx context.Context, opts Options) (*Host, error) {
	h := New(opts)
	if err := h.SetEnabled(true); err != nil {
		return nil, err
	}
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		st := h.Status()
		if st.State == "running" || st.State == "degraded" {
			return h, nil
		}
		if st.State == "failed" {
			h.Stop()
			return nil, errors.New(st.Error)
		}
		select {
		case <-ctx.Done():
			h.Stop()
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
}

func New(opts Options) *Host {
	return &Host{opts: opts, state: "stopped", client: &http.Client{
		Timeout:       12 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (h *Host) preference() string { return filepath.Join(h.opts.DataDir, "enabled") }

func (h *Host) Restore() error {
	h.op.Lock()
	defer h.op.Unlock()
	if h.closed {
		return errors.New("mobile host closed")
	}
	data, err := os.ReadFile(h.preference())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || string(data) != "1" {
		return h.fail(errors.New("mobile host: cannot read access setting"))
	}
	return h.begin()
}

// SetEnabled persists the opt-in before listening. Disabling always shuts down
// this process, even if the user's settings directory became read-only.
func (h *Host) SetEnabled(on bool) error {
	h.op.Lock()
	defer h.op.Unlock()
	if h.closed || h.opts.DataDir == "" {
		return errors.New("mobile host unavailable")
	}
	if !on {
		err := os.Remove(h.preference())
		h.end()
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return h.fail(err)
		}
		h.mu.Lock()
		h.enabled = false
		h.mu.Unlock()
		return nil
	}
	if err := os.MkdirAll(h.opts.DataDir, 0700); err != nil {
		return h.fail(err)
	}
	if err := os.WriteFile(h.preference(), []byte("1"), 0600); err != nil {
		return h.fail(err)
	}
	return h.begin()
}

func (h *Host) Restart() error {
	h.op.Lock()
	defer h.op.Unlock()
	if h.closed || !h.Status().Enabled {
		return errors.New("mobile host is disabled")
	}
	h.end()
	return h.begin()
}

func (h *Host) fail(err error) error {
	h.mu.Lock()
	h.state, h.lastErr = "failed", err.Error()
	h.mu.Unlock()
	return err
}

// begin is called under op. Claim the database before touching host-port.
func (h *Host) begin() error {
	if h.cancel != nil {
		return nil
	}
	h.mu.Lock()
	h.enabled = true
	h.mu.Unlock()
	if h.opts.DataDir == "" || h.opts.BaseURL == "" {
		return h.fail(errors.New("mobilehost: missing data directory or backend"))
	}
	var launch *Launch
	var err error
	switch {
	case h.opts.Packaged:
		exe, e := os.Executable()
		if e != nil {
			return h.fail(e)
		}
		launch, err = resolveBundle(sidecar.BundleDir(exe))
	case len(h.opts.Command) > 0:
		launch = &Launch{Name: h.opts.Command[0], Args: h.opts.Command[1:], Source: "test"}
	default:
		launch, err = Resolve()
	}
	if err != nil {
		return h.fail(err)
	}
	lock, err := lockDataDir(filepath.Join(h.opts.DataDir, "gateway.lock"))
	if err != nil {
		return h.fail(fmt.Errorf("mobile host: exclusive database lock: %w", err))
	}
	h.launch = *launch
	h.mu.Lock()
	h.state, h.lastErr = "starting", ""
	h.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	h.cancel = cancel
	h.done = make(chan struct{})
	go func() {
		defer close(h.done)
		defer lock.Close()
		h.supervise(ctx)
	}()
	return nil
}

func (h *Host) Status() Status {
	h.mu.Lock()
	defer h.mu.Unlock()
	st := Status{State: h.state, Port: h.port, Error: h.lastErr, Enabled: h.enabled, Health: h.health}
	if st.Port > 0 {
		st.URL = fmt.Sprintf("http://127.0.0.1:%d", st.Port)
	}
	return st
}

// Stop is terminal for this desktop session and leaves the next launch's
// preference intact. A late Restore from the backend startup cannot revive it.
func (h *Host) Stop() {
	h.op.Lock()
	defer h.op.Unlock()
	h.closed = true
	h.end()
}

func (h *Host) end() {
	if h.cancel != nil {
		h.cancel()
		<-h.done
		h.cancel = nil
	}
	h.mu.Lock()
	h.state, h.lastErr = "stopped", ""
	h.port, h.health = 0, Health{}
	h.mu.Unlock()
	h.client.CloseIdleConnections()
}

func (h *Host) supervise(ctx context.Context) {
	delays := h.opts.RestartDelays
	if len(delays) == 0 {
		delays = []time.Duration{time.Second, 2 * time.Second, 5 * time.Second, 10 * time.Second, 30 * time.Second}
	}
	for attempt := 0; ctx.Err() == nil; attempt++ {
		start := time.Now()
		err := h.run(ctx)
		_ = os.Remove(filepath.Join(h.opts.DataDir, "host-port"))
		h.mu.Lock()
		h.cmd, h.port, h.health = nil, 0, Health{}
		if ctx.Err() == nil && err != nil {
			h.state, h.lastErr = "starting", err.Error()
		}
		h.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if time.Since(start) > time.Minute {
			attempt = 0
		}
		if attempt >= len(delays) {
			h.fail(err)
			return
		}
		log.Printf("mobile host: %v, retry in %s", err, delays[attempt])
		select {
		case <-ctx.Done():
			return
		case <-time.After(delays[attempt]):
		}
	}
}

func (h *Host) run(ctx context.Context) error {
	portFile := filepath.Join(h.opts.DataDir, "host-port")
	if err := os.Remove(portFile); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	cmd := exec.Command(h.launch.Name, h.launch.Args...)
	cmd.Env = append(os.Environ(), h.launch.Env...)
	cmd.Env = append(cmd.Env, "ALMA_BASE_URL="+h.opts.BaseURL, "ALMA_HOST_DB="+filepath.Join(h.opts.DataDir, "host.db"), "ALMA_HOST_PORT=0", "ALMA_HOST_RUN=1")
	if h.opts.Packaged {
		cmd.Env = append(cmd.Env, "NODE_OPTIONS=", "NODE_PATH=", "DSH_REMOTE_LAN_TLS=1")
	} else {
		cmd.Env = append(cmd.Env, h.opts.Env...)
	}
	cmd.Stdout, cmd.Stderr = h.opts.Output, h.opts.Output
	if cmd.Stdout == nil {
		cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
	}
	cmd.WaitDelay = 2 * time.Second
	hideConsole(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("mobile host: launch %s: %w", h.launch.Source, err)
	}
	job := contain(cmd.Process.Pid)
	if runtime.GOOS == "windows" && job == 0 {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return errors.New("mobile host: failed to assign Windows job")
	}
	defer closeJob(job)
	h.mu.Lock()
	h.cmd = cmd
	h.mu.Unlock()
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	defer func() {
		select {
		case <-exited:
			return
		default:
		}
		if st := h.Status(); st.URL != "" {
			timeout, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			if h.ownerHTTP(timeout, http.MethodPost, st.URL+"/shutdown", nil, nil) == nil {
				select {
				case <-exited:
					return
				case <-timeout.Done():
				}
			}
		}
		if job != 0 {
			terminateJob(job)
		}
		_ = cmd.Process.Kill()
		<-exited
	}()
	deadline := time.Now().Add(20 * time.Second)
	port, misses := 0, 0
	delay := time.Duration(0)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-exited:
			return errors.New("mobile host exited unexpectedly")
		case <-time.After(delay):
		}
		if port == 0 {
			if time.Now().After(deadline) {
				return errors.New("mobile host startup timed out")
			}
			delay = 100 * time.Millisecond
			raw, err := os.ReadFile(portFile)
			if err != nil {
				continue
			}
			candidate, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil || candidate <= 0 || candidate > 65535 {
				continue
			}
			port = candidate
		}
		health, err := h.probe(ctx, port)
		if err != nil {
			if h.Status().Port == 0 {
				port = 0
				continue
			}
			misses++
			if misses >= 3 {
				return err
			}
			continue
		}
		delay = 3 * time.Second
		misses = 0
		h.mu.Lock()
		h.port, h.health = port, health
		h.state, h.lastErr = "running", ""
		if health.Upstream != "connected" || health.TLS != "ready" {
			h.state = "degraded"
		}
		h.mu.Unlock()
	}
}

func (h *Host) probe(ctx context.Context, port int) (Health, error) {
	ctx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/health", port), nil)
	if err != nil {
		return Health{}, err
	}
	resp, err := h.client.Do(req)
	if err != nil {
		return Health{}, err
	}
	defer resp.Body.Close()
	var health Health
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 16384)).Decode(&health) != nil ||
		health.Status != "ok" || health.Version == "" || (health.Upstream == "connected" && (health.DeviceID == "" || health.InstanceID == "")) ||
		(h.launch.Version != "" && health.Version != h.launch.Version) {
		return Health{}, errors.New("mobile host: invalid health response or bundle version")
	}
	return health, nil
}
