package mobilehost

import (
	"os"
	"path/filepath"
	"testing"
)

// A stale checkout next to Alma must never override the local development build.
func TestResolveLocalGateway(t *testing.T) {
	t.Setenv("ALMA_MOBILE_HOST_CMD", "")
	t.Setenv("ALMA_MOBILE_HOST_SCRIPT", "")
	root := t.TempDir()
	old := filepath.Join(root, "dsh-mobile", "packages", "dsh-remote", "lib", "alma-host.js")
	local := filepath.Join(root, "alma", "mobile-gateway", "dist", "lib", "alma-host.js")
	for _, p := range []string{old, local} {
		if err := os.MkdirAll(filepath.Dir(p), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("// fixture"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(filepath.Join(root, "alma"))
	launch, err := Resolve()
	if err != nil || len(launch.Args) != 1 || launch.Args[0] != local {
		t.Fatalf("wrong gateway: %v, %v", launch, err)
	}
}
