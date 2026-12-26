package main

// Build from this checkout unless the caller supplied a complete, reviewed pin.
// Both paths pass through the same digest and entry-point checks.

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type gatewayPin struct {
	Dir     string
	Version string
	SHA256  string
}

// stageMobileHost runs the local build in the selected Alma repository. Never trust
// an old dist directory or a candidate file left behind by an earlier build.
func (p *packer) stageMobileHost(srv string) error {
	if os.Getenv("ALMA_MOBILE_GATEWAY_DIR") != "" || os.Getenv("ALMA_MOBILE_GATEWAY_VERSION") != "" || os.Getenv("ALMA_MOBILE_GATEWAY_SHA256") != "" {
		return stagePinnedGateway(srv)
	}
	lib := strings.TrimSpace(os.Getenv("ALMA_MOBILE_HOST_LIB"))
	if p.goos == "windows" || lib == "" {
		cmd := exec.Command("node", "mobile-gateway/scripts/build.mjs")
		cmd.Dir = p.repo
		cmd.Stderr = os.Stderr
		out, err := cmd.Output()
		if err != nil {
			return fmt.Errorf("build Alma mobile gateway: %w", err)
		}
		var pin gatewayPin
		if err := json.Unmarshal(out, &pin); err != nil || filepath.Clean(pin.Dir) != filepath.Join(p.repo, "mobile-gateway", "dist") {
			return errors.New("invalid local gateway build result")
		}
		logf("Alma mobile gateway %s, manifest %s", pin.Version, pin.SHA256)
		return stageVerifiedGateway(srv, pin.Dir, pin.SHA256, pin.Version)
	}
	// Explicit legacy development overrides remain available outside Windows.
	if !exists(filepath.Join(lib, "alma-host.js")) || !exists(filepath.Join(lib, "zcode-acp.js")) {
		logf("Not bundling mobile host: %s lacks alma-host.js/zcode-acp.js (set ALMA_MOBILE_HOST_LIB)", lib)
		return nil
	}
	dest := filepath.Join(srv, "mobile-host")
	if err := copyTree(lib, filepath.Join(dest, "lib")); err != nil {
		return fmt.Errorf("mobile host lib: %w", err)
	}
	manifest := filepath.Join(filepath.Dir(lib), "package.json")
	if exists(manifest) {
		if err := copyFile(manifest, filepath.Join(dest, "package.json"), 0o644); err != nil {
			return fmt.Errorf("mobile host package.json: %w", err)
		}
	} else {
		// alma-host.js reads ../package.json for its version; keep a valid
		// manifest even when the source checkout has no package.json.
		if err := os.WriteFile(filepath.Join(dest, "package.json"), []byte("{\"name\":\"dsh-remote\",\"version\":\"0.0.0\",\"type\":\"module\"}\n"), 0o644); err != nil {
			return fmt.Errorf("mobile host package.json: %w", err)
		}
	}
	logf("Staged mobile host -> %s", dest)
	return nil
}

// The build environment supplies the pin from the reviewed release candidate.
// Only manifest-listed, hash-checked files are allowed into the installation.
func stagePinnedGateway(srv string) error {
	root := os.Getenv("ALMA_MOBILE_GATEWAY_DIR")
	pin := os.Getenv("ALMA_MOBILE_GATEWAY_SHA256")
	version := os.Getenv("ALMA_MOBILE_GATEWAY_VERSION")
	return stageVerifiedGateway(srv, root, pin, version)
}

func stageVerifiedGateway(srv, root, pin, version string) error {
	if root == "" || pin == "" || version == "" {
		return errors.New("A gateway override requires ALMA_MOBILE_GATEWAY_DIR, ALMA_MOBILE_GATEWAY_SHA256 and ALMA_MOBILE_GATEWAY_VERSION")
	}
	checked := func(name, digest string) ([]byte, error) {
		if !fs.ValidPath(name) || strings.ContainsAny(name, "\\:") {
			return nil, fmt.Errorf("invalid gateway path %q", name)
		}
		path := filepath.Join(root, filepath.FromSlash(name))
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			return nil, fmt.Errorf("missing gateway file %q", name)
		}
		data, err := os.ReadFile(path)
		if err != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != digest {
			return nil, fmt.Errorf("gateway digest mismatch: %s", name)
		}
		return data, nil
	}
	manifest, err := checked("manifest.json", pin)
	if err != nil {
		return err
	}
	var m struct {
		Schema, Version, Node, Host, Checksums, Revision, Lock, Source string
		Protocol                                                       struct{ Major, Minor int }
	}
	if json.Unmarshal(manifest, &m) != nil || m.Schema != "alma-mobile-gateway/v1" || m.Version != version || m.Node != "24.11.1" || m.Host != "alma" || m.Protocol.Major != 1 || m.Protocol.Minor != 37 || len(m.Revision) != 40 || len(m.Lock) != 64 || len(m.Source) != 64 {
		return errors.New("incompatible mobile gateway manifest")
	}
	checks, err := checked("checksums.json", m.Checksums)
	if err != nil {
		return err
	}
	var files map[string]string
	if json.Unmarshal(checks, &files) != nil {
		return errors.New("invalid gateway checksum list")
	}
	for _, name := range []string{"lib/alma-host.js", "lib/zcode-acp.js", "lib/panel/index.js", "package.json"} {
		if files[name] == "" {
			return fmt.Errorf("missing gateway entry %s", name)
		}
	}
	dest := filepath.Join(srv, "mobile-host")
	if err := os.Mkdir(dest, 0755); err != nil {
		return err
	}
	for name, digest := range files {
		if name != "package.json" && (!strings.HasPrefix(name, "lib/") || !strings.HasSuffix(name, ".js")) {
			return fmt.Errorf("unexpected gateway file: %s", name)
		}
		data, e := checked(name, digest)
		if e != nil {
			return e
		}
		if name == "package.json" {
			var pkg struct{ Version, Type string }
			if json.Unmarshal(data, &pkg) != nil || pkg.Version != version || pkg.Type != "module" {
				return errors.New("gateway package does not match manifest")
			}
		}
		file := filepath.Join(dest, filepath.FromSlash(name))
		if e = os.MkdirAll(filepath.Dir(file), 0755); e != nil {
			return e
		}
		if e = os.WriteFile(file, data, 0644); e != nil {
			return e
		}
	}
	if err := os.WriteFile(filepath.Join(dest, "checksums.json"), checks, 0644); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dest, "manifest.json"), manifest, 0644)
}

// Exercise the post-branding runtime and all imports before an installer is produced.
func checkGatewayRuntime(srv, node string) error {
	const probe = `
		import { DatabaseSync } from 'node:sqlite'
		import { createSecureContext } from 'node:tls'
		if (process.versions.node !== "24.11.1" || typeof WebSocket !== "function") throw new Error("unsupported runtime")
		const db = new DatabaseSync(':memory:')
		db.prepare('SELECT 1').get()
		db.close()
		createSecureContext()
		await import('./mobile-host/lib/alma-host.js')
		await import('./mobile-host/lib/zcode-acp.js')
	`
	cmd := exec.Command(node, "--input-type=module", "-e", probe)
	cmd.Dir = srv
	cmd.Env = append(os.Environ(), "ALMA_HOST_RUN=", "ZCODE_ACP_RUN=", "NODE_PATH=", "NODE_OPTIONS=")
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("gateway runtime check: %w: %s", err, output)
	}
	return nil
}
