package mobilerelay

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMobileAPK(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ALMA_MOBILE_UPDATE_DIR", dir)
	if err := os.Mkdir(filepath.Join(dir, "trial"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "trial", "mobile.apk"), make([]byte, 1048580), 0600); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		path string
		size int
	}{
		{"trial/mobile.apk?offset=0", 1048576},
		{"trial/mobile.apk?offset=1048576", 4},
		{"trial/mobile.apk?offset=-1", 0},
		{"trial/../trial/mobile.apk", 0},
		{"trial/key.pem", 0},
	} {
		status, b := mobileAPK("/__alma_apk__/" + test.path)
		if len(b) != test.size || (status == 200) != (test.size > 0) {
			t.Fatalf("%s: %d (%d)", test.path, status, len(b))
		}
	}
}
