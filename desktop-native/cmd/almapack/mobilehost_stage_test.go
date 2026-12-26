package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// TestStageMobileHostCopiesWholeLibAndManifest verifies the staged layout
// keeps the ../package.json depth alma-host.js expects and copies panel/chunks.
func TestStageMobileHostCopiesWholeLibAndManifest(t *testing.T) {
	root := t.TempDir()
	pkg := filepath.Join(root, "dsh-remote")
	lib := filepath.Join(pkg, "lib")
	if err := os.MkdirAll(filepath.Join(lib, "panel"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"alma-host.js", "zcode-acp.js", "chunk-abc.js"} {
		if err := os.WriteFile(filepath.Join(lib, name), []byte("// "+name+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(lib, "panel", "index.js"), []byte("// panel\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pkg, "package.json"), []byte(`{"name":"dsh-remote","version":"1.2.3","type":"module"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ALMA_MOBILE_HOST_LIB", lib)
	srv := filepath.Join(root, "alma-server")
	if err := os.MkdirAll(srv, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := (&packer{repo: root}).stageMobileHost(srv); err != nil {
		t.Fatalf("stageMobileHost: %v", err)
	}
	for _, rel := range []string{
		"mobile-host/lib/alma-host.js",
		"mobile-host/lib/zcode-acp.js",
		"mobile-host/lib/chunk-abc.js",
		"mobile-host/lib/panel/index.js",
		"mobile-host/package.json",
	} {
		if !exists(filepath.Join(srv, rel)) {
			t.Errorf("missing staged file %s", rel)
		}
	}
}

// An explicit legacy development override may omit the optional host.
func TestStageMobileHostSkipsWithoutSource(t *testing.T) {
	t.Setenv("ALMA_MOBILE_HOST_LIB", filepath.Join(t.TempDir(), "missing"))
	srv := t.TempDir()
	if err := (&packer{repo: t.TempDir()}).stageMobileHost(srv); err != nil {
		t.Fatalf("stageMobileHost should skip missing source: %v", err)
	}
	if exists(filepath.Join(srv, "mobile-host")) {
		t.Fatal("mobile-host staged without a source")
	}
}

// Production must not silently ship a desktop without its selected gateway.
func TestWindowsMobileHostRejectsMissingSource(t *testing.T) {
	t.Setenv("ALMA_MOBILE_GATEWAY_DIR", "")
	t.Setenv("ALMA_MOBILE_GATEWAY_SHA256", "")
	t.Setenv("ALMA_MOBILE_HOST_LIB", t.TempDir())
	if err := (&packer{repo: t.TempDir(), goos: "windows"}).stageMobileHost(t.TempDir()); err == nil {
		t.Fatal("accepted missing or unpinned gateway")
	}
}

// Exercise the same digest chain used by the Windows packager without installing anything.
func TestWindowsGatewayPinCoversTransitiveChunks(t *testing.T) {
	dir := t.TempDir()
	write := func(name, value string) string {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0644); err != nil {
			t.Fatal(err)
		}
		return fmt.Sprintf("%x", sha256.Sum256([]byte(value)))
	}
	files := map[string]string{"package.json": write("package.json", `{"version":"1.0","type":"module"}`)}
	for _, name := range []string{"lib/alma-host.js", "lib/zcode-acp.js", "lib/panel/index.js", "lib/chunk.js"} {
		files[name] = write(name, "export {}")
	}
	checks, _ := json.Marshal(files)
	manifest, _ := json.Marshal(map[string]any{
		"version": "1.0", "node": "24.11.1", "schema": "alma-mobile-gateway/v1", "host": "alma", "protocol": map[string]int{"major": 1, "minor": 37},
		"checksums": write("checksums.json", string(checks)), "revision": fmt.Sprintf("%040d", 1), "lock": fmt.Sprintf("%064d", 1), "source": fmt.Sprintf("%064d", 2),
	})
	t.Setenv("ALMA_MOBILE_GATEWAY_DIR", dir)
	t.Setenv("ALMA_MOBILE_GATEWAY_VERSION", "1.0")
	t.Setenv("ALMA_MOBILE_GATEWAY_SHA256", write("manifest.json", string(manifest)))
	if err := stagePinnedGateway(t.TempDir()); err != nil {
		t.Fatal(err)
	}
	write("lib/chunk.js", "changed")
	if err := stagePinnedGateway(t.TempDir()); err == nil {
		t.Fatal("accepted changed chunk")
	}
}

// Optional integration check runs with a freshly built external candidate.
func TestStageBuiltGateway(t *testing.T) {
	if os.Getenv("ALMA_MOBILE_GATEWAY_DIR") == "" {
		t.Skip("requires a pinned gateway candidate")
	}
	root := t.TempDir()
	if err := stagePinnedGateway(root); err != nil {
		t.Fatal(err)
	}
	if err := checkGatewayRuntime(root, "node"); err != nil {
		t.Fatal(err)
	}
}

func TestGatewayRuntimeRejectsUnresolvedImports(t *testing.T) {
	root := t.TempDir()
	lib := filepath.Join(root, "mobile-host", "lib")
	if err := os.MkdirAll(lib, 0755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"alma-host.js", "zcode-acp.js"} {
		if err := os.WriteFile(filepath.Join(lib, name), []byte("import './missing.js'"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if err := checkGatewayRuntime(root, "node"); err == nil {
		t.Fatal("unresolved runtime dependency passed")
	}
}

// The standalone path must not fall back to a local build on partial pins.
func TestPartialGatewayOverride(t *testing.T) {
	t.Setenv("ALMA_MOBILE_GATEWAY_DIR", t.TempDir())
	t.Setenv("ALMA_MOBILE_GATEWAY_VERSION", "")
	t.Setenv("ALMA_MOBILE_GATEWAY_SHA256", "")
	if err := (&packer{repo: t.TempDir(), goos: "windows"}).stageMobileHost(t.TempDir()); err == nil {
		t.Fatal("accepted a partial override")
	}
}
