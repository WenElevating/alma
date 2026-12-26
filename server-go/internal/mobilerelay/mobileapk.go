package mobilerelay

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
)

var mobileAssetPath = regexp.MustCompile(`^/__alma_apk__/([a-z][a-z0-9-]{0,31})/(manifest\.json|[A-Za-z0-9_-][A-Za-z0-9_.-]{0,126}\.apk)(?:\?offset=([0-9]{1,9}))?$`)

// mobileAPK serves one bounded read, exclusively after the E2E handshake.
// No directory listing, caller-supplied paths or writes.
func mobileAPK(path string) (int, []byte) {
	m := mobileAssetPath.FindStringSubmatch(path)
	if m == nil {
		return 404, nil
	}
	manifest := m[2] == "manifest.json"
	if manifest && m[3] != "" {
		return 404, nil
	}
	offset, _ := strconv.ParseInt(m[3], 10, 64)
	dir := os.Getenv("ALMA_MOBILE_UPDATE_DIR")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return 404, nil
		}
		dir = filepath.Join(home, ".alma", "mobile-updates", "android")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return 404, nil
	}
	defer root.Close()
	folder, err := root.Lstat(m[1])
	if err != nil || !folder.IsDir() {
		return 404, nil
	}
	name := filepath.Join(m[1], m[2])
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || offset >= info.Size() || info.Size() > 300<<20 || manifest && info.Size() > 128<<10 {
		return 404, nil
	}
	f, err := root.Open(name)
	if err != nil {
		return 404, nil
	}
	defer f.Close()
	buf := make([]byte, min(int64(1<<20), info.Size()-offset))
	if _, err = io.ReadFull(io.NewSectionReader(f, offset, int64(len(buf))), buf); err != nil {
		return 404, nil
	}
	return 200, buf
}
