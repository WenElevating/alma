//go:build !js

// Alma desktop, native: the Alma desktop app drawn by MyGo on the GPU,
// talking to the Alma backend (alma-server / the Electron main process) over
// its HTTP and WebSocket API.
package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"github.com/yetone/alma/desktop-native/internal/app"
	"github.com/yetone/alma/desktop-native/internal/herdr"
	"github.com/yetone/alma/desktop-native/internal/mobilehost"
	"github.com/yetone/alma/desktop-native/internal/nupdate"
	"github.com/yetone/alma/desktop-native/internal/sidecar"
)

func main() {
	var mobileLock sync.Mutex
	var quitting bool
	app.LaunchMark("main")     // launch_trace.go: ALMA_LAUNCH_TRACE only
	nupdate.KeepInheritedFDs() // nupdate/sl1_inherited_fds_linux.go: an AppImage runtime's keepalive pipe stays out of every child
	if exe, err := os.Executable(); err == nil {
		// z1_runasnode.go: Electron-era helpers (computer-use MCP) run
		// Alma as Node; they must not start a second app.
		if code, ok := sidecar.Z1RunAsNode(exe, os.Args[1:]); ok {
			os.Exit(code)
		}
	}
	if len(os.Args) > 1 && os.Args[1] == herdr.SlVDHelperArg {
		// sl_vdisplay_darwin.go: the display at the phone's shape lives in
		// this process; Alma ends it by closing our stdin.
		os.Exit(herdr.SlVDHelperMain(os.Args[2:], os.Stdin, os.Stdout))
	}
	if len(os.Args) > 1 && os.Args[1] == herdr.SlVDProbeArg {
		os.Exit(herdr.SlVDProbeMain(os.Stdout)) // the helper's look at the displays
	}
	if len(os.Args) > 1 && os.Args[1] == "--self-test" {
		os.Exit(selfTest(os.Args[2:])) // selftest.go
	}
	if app.Z1AppImageExitAfterInstall() {
		return // z1_electron_migrate.go: electron-updater only installed this AppImage
	}
	if !mygo.App.RequestSingleInstanceLock() {
		return // the first instance takes our arguments (OnSecondInstance)
	}
	app.Fa6Logs()            // fa6_logs.go: userData/logs/native.log, main-crash.log
	app.LcInstall()          // lc_lifecycle.go: userData/lifecycle.log
	app.Z1MigrateElectron()  // z1_electron_migrate.go
	app.Fa6WindowsIdentity() // fa6_aumid_windows.go: com.yetone.alma, before any window
	app.InitMemoryPolicy()   // mem_cache.go: default GOMEMLIMIT + periodic heap release (Discord: xiaoyumuxi)
	// A frame that stalls goes to native.log with what it did — how long
	// text layout took and the largest text it laid out — so a reported
	// beachball can be matched to its cause (Discord: Sloan).
	ui.LogSlowFrames(300 * time.Millisecond)
	a := app.New()
	a.MenusRegisterOpenHandlers()             // capture macOS cold-launch Finder "Open With" / Dock drops before Run
	var server atomic.Pointer[sidecar.Server] // set as soon as it is spawned: a quit while it starts stops it too
	a.SetSidecarHolder(&server)               // settings_daemon.go: live sidecar <-> background daemon handoff
	launchSettings := app.Gd1Prefetch()       // gd1_launch.go: the remembered launch target, read before any window

	mygo.App.WhenReady(func() {
		app.N1ProbeWindowRadius()             // n1_wincorners.go: the system's corners on macOS 26+
		app.N1LaunchCorners(launchSettings()) // n1_wincorners.go: or the large ones the user keeps
		opts := mygo.WindowOptions{
			Title:                "Alma",
			Width:                1200,
			Height:               800,
			MinWidth:             500, // a third of the screen in Split View; the sidebar steps aside (sidebar_narrow.go)
			MinHeight:            600,
			StateKey:             "main",
			TitleBarStyle:        mygo.TitleBarHidden,
			TrafficLightPosition: &mygo.Point{X: 19, Y: 21},
			HideWindowButtons:    runtime.GOOS != "darwin", // frame:false: the view draws the controls (gwmine_controls.go)
			BackgroundColor:      "light-dark(#ffffff, #282c34)",
			CornerRadius:         app.VbWindowCornerRadius(), // Layout.tsx rounded-[26px] on macOS
			Vibrancy:             app.VbMainVibrancy(),       // Mica on Windows 11 (vb_window.go)
			Content:              ui.View(a.View),
		}
		if !a.Gd1ClientOnly(launchSettings()) { // gd1_launch.go: no backend, no ports, no local database writes
			sidecar.PrewarmPath() // fa6_path.go: the login shell's PATH, looked up while the window is built
		}
		a.Gd1LaunchTheme(launchSettings()) // gd1_launch_theme.go: open in Alma's theme, not the system's
		opts.BackgroundColor = a.WindowBackground()
		opensLocal := a.Gd1OpensLocal()
		if opensLocal && a.StartMinimized(launchSettings()) { // menus_a3.go: Start minimized
			opensLocal = false // shown (or minimized) by the launch, not at once
		}
		silentRestore := opensLocal && a.UpdRestoreSilentLaunch()
		first := opts
		first.Hidden = !opensLocal || silentRestore // a remembered host opens instead (or asks first); silent OS-workspace restore shows inactive
		win := mygo.NewWindow(first)
		win.OnReadyToShow(func() { app.LaunchMark("first-frame") })
		a.C3SetMainWindowFactory(func() *mygo.Window { // tray Show Alma recreates a destroyed window
			o := opts
			o.Content = ui.View(a.View)
			o.BackgroundColor = a.WindowBackground()
			return mygo.NewWindow(o)
		})
		a.Attach(win)
		if a.Gd1Boot(opensLocal) {
			return // gd1_launch.go: client-only: no backend, no tray, no ports
		}
		if silentRestore {
			win.ShowInactive()
		}
		a.SetupSystem()
		app.Z1AfterReady() // z1_electron_migrate.go: Electron's login item
		app.Gb1Start(a)    // gb1_posthog.go: PostHog analytics (no build key: off)
		// The alma command (internal/sidecar/fa6_cli.go).
		go sidecar.Fa6InstallCLI()
		// wb1_webprune.go: earlier versions' Web UI files an in-place NSIS update kept.
		if exe, err := os.Executable(); err == nil {
			go sidecar.Wb1PruneWeb(exe)
		}
		a.BackendDeadline() // bk_wait.go: no endless spinner
		go func() {
			env := sync.OnceValue(app.SafeStorageEnv) // ss_server_key.go: the secrets table's keychain key
			go env()                                  // asked now, waited for only when the server starts
			s, err := sidecar.StartWith(context.Background(), sidecar.Options{
				Attach:          true,
				Output:          app.Fa6LogOutput(),
				EnvLater:        env,
				AppVersion:      mygo.App.Version(),
				KeychainService: sidecar.DetectKeychainService(),
				OnSpawn:         func(s *sidecar.Server) { server.Store(s) },
			})
			if err != nil {
				log.Printf("backend: %v", err)
				win.Update(func() { a.SetBackendError(err) })
				a.Gd1ShowLocal()
				return
			}
			server.Store(s)
			a.Connect(s.BaseURL)
			a.Gd1Launch()
			mobileLock.Lock()
			if !quitting {
				startMobileHost(a, s.BaseURL)
			}
			mobileLock.Unlock()
		}()
	})
	mygo.App.OnQuit(func() {
		app.LocalFlush() // local_store.go: the last moment's drafts and settings, before any wait
		app.Gb1Flush()   // gb1_posthog.go: send what is queued, ≤2s
		a.Close()
		app.LocalFlush() // and what closing changed
		mobileLock.Lock()
		quitting = true
		a.StopMobileHost()
		mobileLock.Unlock()
		if s := server.Load(); s != nil && s.Owned {
			s.Stop()
		}
	})
	if err := mygo.App.Run(); err != nil {
		log.Println(err)
		os.Exit(1)
	}
}

// startMobileHost launches the dsh-mobile (mobile.v1) host sidecar and
// installs its status/control block for Settings → Mobile (dsh-mobile).
func startMobileHost(a *app.App, baseURL string) {
	exe, _ := os.Executable()
	_, bundleErr := os.Stat(sidecar.BundleDir(exe))
	mh := mobilehost.New(mobilehost.Options{
		BaseURL:  baseURL,
		Packaged: bundleErr == nil || !os.IsNotExist(bundleErr),
		DataDir:  filepath.Join(sidecar.Gd1DataDir(), "mobile-host-v2"),
		Output:   app.Fa6LogOutput(),
	})
	if err := mh.Restore(); err != nil {
		log.Printf("mobile host: %v", err)
	}
	a.SetMobileHost(&app.MobileHostControl{
		Status: func() app.MobileHostStatus {
			st := mh.Status()
			return app.MobileHostStatus{Enabled: st.Enabled, Version: st.Version, Upstream: st.Upstream, TLS: st.TLS, State: st.State, Port: st.Port, URL: st.URL, Error: st.Error}
		},
		PanelURL:   mh.PanelURL,
		SetEnabled: mh.SetEnabled, Restart: mh.Restart, Control: mh.Control,
		Stop: mh.Stop,
		OpenPairing: func(ctx context.Context) (*app.MobilePairingInfo, error) {
			d, err := mh.OpenPairing(ctx)
			if err != nil {
				return nil, err
			}
			return &app.MobilePairingInfo{
				URI:         d.URI(),
				ExpiresAt:   d.ExpiresAt,
				TTLMs:       d.TTLMs,
				ManualCode:  d.ManualCode,
				ConfirmCode: d.ConfirmCode,
			}, nil
		},
		PendingPairings: func(ctx context.Context) ([]app.MobilePendingPairing, error) {
			items, err := mh.PendingPairings(ctx)
			if err != nil {
				return nil, err
			}
			out := make([]app.MobilePendingPairing, 0, len(items))
			for _, item := range items {
				out = append(out, app.MobilePendingPairing{
					RequestID: item.RequestID, Name: item.Name, Fingerprint: item.Fingerprint, ExpiresAt: item.ExpiresAt,
				})
			}
			return out, nil
		},
		ApprovePairing: mh.ApprovePairing,
		RejectPairing:  mh.RejectPairing,
		Devices: func(ctx context.Context) ([]app.MobilePairedDevice, error) {
			items, err := mh.Devices(ctx)
			if err != nil {
				return nil, err
			}
			out := make([]app.MobilePairedDevice, 0, len(items))
			for _, item := range items {
				out = append(out, app.MobilePairedDevice{
					DeviceID: item.DeviceID, Name: item.Name, Scopes: item.Scopes, CreatedAt: item.CreatedAt,
					WorkspaceIDs: item.WorkspaceIDs, WorkspaceScope: item.WorkspaceScope,
				})
			}
			return out, nil
		},
		RevokeDevice: mh.RevokeDevice,
	})
}
