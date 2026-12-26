package mobilehost

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// TestGatewayCycles requires a disposable loopback fixture, never a user's desktop.
// Exercise a real Node gateway, one database and both orderly and abrupt exits.
func TestGatewayCycles(t *testing.T) {
	base := os.Getenv("ALMA_GATEWAY_TEST_URL")
	if base == "" {
		t.Skip("requires isolated Alma test server")
	}
	if !strings.HasPrefix(base, "http://127.0.0.1:") {
		t.Fatal("not a loopback fixture")
	}
	node := os.Getenv("ALMA_GATEWAY_TEST_NODE")
	script := filepath.Join(os.Getenv("ALMA_MOBILE_GATEWAY_DIR"), "lib", "alma-host.js")
	dir := t.TempDir()
	h := New(Options{BaseURL: base, DataDir: dir, Command: []string{node, script}, RestartDelays: []time.Duration{100 * time.Millisecond}})
	defer h.Stop()
	for i := 0; i < 100; i++ {
		if err := h.SetEnabled(true); err != nil {
			t.Fatal(err)
		}
		st := waitStatus(t, h, "running")
		h.mu.Lock()
		cmd := h.cmd
		h.mu.Unlock()
		if cmd == nil || st.TLS != "ready" {
			t.Fatal("gateway did not become ready")
		}
		if err := cmd.Process.Kill(); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(15 * time.Second)
		for {
			h.mu.Lock()
			recovered := h.cmd != nil && h.cmd != cmd && h.state == "running"
			h.mu.Unlock()
			if recovered {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("cycle %d failed to recover: %+v", i, h.Status())
			}
			time.Sleep(20 * time.Millisecond)
		}
		second := h.Status()
		if second.InstanceID != st.InstanceID || second.TLS != "ready" {
			t.Fatal("unexpected server identity or TLS")
		}
		if err := h.SetEnabled(false); err != nil {
			t.Fatal(err)
		}
		for _, port := range []int{st.Port, second.Port} {
			conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), time.Second)
			if err == nil {
				conn.Close()
				t.Fatalf("cycle %d leaked listener", i)
			}
		}
		if _, err := os.Stat(filepath.Join(dir, "host-port")); !os.IsNotExist(err) {
			t.Fatal("stale discovery file")
		}
		t.Logf("cycle %d: crash recovered, graceful stop, both ports closed", i+1)
	}
	const verify = `const {DatabaseSync}=require("node:sqlite")
 for (const name of process.argv.slice(1)) {
  const db=new DatabaseSync(name, {readOnly:true})
  if (db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") process.exit(1)
  db.close()
 }`
	db := filepath.Join(dir, "host.db")
	if out, err := exec.Command(node, "-e", verify, db, db+".delivery.sqlite").CombinedOutput(); err != nil {
		t.Fatalf("database integrity: %v, %s", err, out)
	}
}
