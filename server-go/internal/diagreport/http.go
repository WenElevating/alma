// The HTTP surface. This is the only file that knows a status code or a
// header: the report route mirrors the gateway's logReport RPC (one route,
// the phase in the body), so the phone's uploader has the same shape over
// the tunnel as over the gateway.
//
// Who may call: the report and host-log routes answer a paired phone's
// tunnel only (mobilerelay.FromPhone), never a program on this computer and
// never a reverse proxy's client; the list route is the other way round.
// Over the tunnel the phone sees the status and a small JSON body, so each
// protocol code has a status of its own and the body says which it was.
package diagreport

import (
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/router"
)

const (
	reportPath  = "/api/diagnostics/report"
	hostLogPath = "/api/diagnostics/host-log"
	listPath    = "/api/diagnostics/reports"

	// EnvReportDir moves the reports elsewhere than under the data dir.
	EnvReportDir = "ALMA_DIAGNOSTIC_REPORT_DIR"

	reportDirName   = "diagnostic-reports"
	fallbackOwner   = "phone"
	hostTailDefault = 200
	hostTailMax     = 500
)

// Config wires the routes.
type Config struct {
	// DataDir is the server's data directory; reports go in a folder of it.
	DataDir string
	// FromPhone says whether a request arrived through a paired phone's
	// tunnel. Nil disables the phone routes.
	FromPhone func(*http.Request) bool
	// Owner names the pairing a request belongs to (the server passes
	// mobilerelay.PairingOf). It is consulted only behind FromPhone, so
	// it may trust the tunnel's marks; nil files everything under "phone".
	Owner func(*http.Request) string
	// RelayLog is the mobile relay's log; the report appendix host.log is
	// its window, and the host-log route tails it. Empty drops both.
	RelayLog string
	// WithoutSysinfo leaves host.sysinfo out of the reports.
	WithoutSysinfo bool
	Redact         func(string) string
	Now            func() time.Time
	Log            func(string)
}

// Register adds the routes under the diagnostics group and returns the
// service, whose Prune the server runs once at start.
func Register(r *router.Registry, cfg Config) *Service {
	svc := &Service{Now: cfg.Now, Log: cfg.Log, Redact: cfg.Redact, fromPhone: cfg.FromPhone, ownerOf: cfg.Owner}
	if svc.Redact == nil {
		svc.Redact = RedactText
	}
	store, e := OpenFS(ReportDir(cfg.DataDir), StoreOptions{Now: cfg.Now, Log: cfg.Log})
	if e != nil {
		// An unreadable directory disables storing, never the server: every
		// phase then answers REPORT_UNAVAILABLE.
		log.Printf("[diagreport] report directory unavailable: %v", e)
		store, _ = OpenFS("", StoreOptions{Now: cfg.Now, Log: cfg.Log})
	}
	svc.Store = store
	if cfg.RelayLog != "" {
		svc.hostLog = NewTailFile("host.log", cfg.RelayLog, cfg.RelayLog+".1")
		svc.hostLog.Redact = svc.Redact
		svc.Appendices = append(svc.Appendices, svc.hostLog)
	}
	if !cfg.WithoutSysinfo {
		svc.Appendices = append(svc.Appendices, NewSysinfo())
	}
	r.Handle(http.MethodPost, reportPath, Group, true, svc.handleReport)
	r.Handle(http.MethodGet, hostLogPath, Group, false, svc.handleHostLog)
	r.Handle(http.MethodGet, listPath, Group, false, svc.handleList)
	return svc
}

// ReportDir is where reports live: ALMA_DIAGNOSTIC_REPORT_DIR, else a
// folder of the data dir, else nowhere (storing is off).
func ReportDir(dataDir string) string {
	if env := os.Getenv(EnvReportDir); env != "" {
		return env
	}
	if dataDir == "" {
		return ""
	}
	return filepath.Join(dataDir, reportDirName)
}

func (s *Service) phone(r *http.Request) bool { return s.fromPhone != nil && s.fromPhone(r) }

// owner names the pairing behind the request, as the tunnel marked it
// (the caller has already made sure it is a phone's tunnel).
func (s *Service) ownerID(r *http.Request) string {
	if s.ownerOf != nil {
		if v := s.ownerOf(r); v != "" {
			return v
		}
	}
	return fallbackOwner
}

// here says the request came straight from a program on this computer
// (as debugsrv.here does).
func here(r *http.Request) bool {
	h, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback() &&
		r.Header.Get("X-Forwarded-For") == "" && r.Header.Get("Forwarded") == ""
}

// writeError sends the protocol code with its status and a short message.
func writeError(w http.ResponseWriter, r *http.Request, e *Error) error {
	httpx.JSON(w, r, StatusOf(e.Code), map[string]any{"error": map[string]any{"code": e.Code, "message": e.Error()}})
	return nil
}

func (s *Service) handleReport(w http.ResponseWriter, r *http.Request, body []byte, over bool) error {
	if !s.phone(r) {
		return writeError(w, r, fail(CodeForbidden))
	}
	if over {
		return writeError(w, r, fail(CodeTooLarge))
	}
	args, e := ParseArgs(body)
	if e != nil {
		return writeError(w, r, e)
	}
	result, e := s.Report(s.ownerID(r), args)
	if e != nil {
		return writeError(w, r, e)
	}
	httpx.JSON(w, r, http.StatusOK, result)
	return nil
}

func (s *Service) handleHostLog(w http.ResponseWriter, r *http.Request, _ []byte, _ bool) error {
	if !s.phone(r) {
		return writeError(w, r, fail(CodeForbidden))
	}
	q := r.URL.Query()
	after, _ := strconv.ParseInt(q.Get("after_seq"), 10, 64)
	limit, _ := strconv.Atoi(q.Get("max"))
	if limit <= 0 {
		limit = hostTailDefault
	}
	limit = min(limit, hostTailMax)
	entries := []HostLogEntry{}
	next := after
	if s.hostLog != nil {
		entries, next = s.hostLog.Entries(after, limit)
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.JSON(w, r, http.StatusOK, map[string]any{"entries": entries, "next_seq": next, "host_build": HostBuild()})
	return nil
}

// handleList is for a program on this computer (a script checking a report
// landed, the desktop's own panel later); a phone's tunnel gets a 404.
func (s *Service) handleList(w http.ResponseWriter, r *http.Request, _ []byte, _ bool) error {
	if !here(r) || s.phone(r) {
		http.NotFound(w, r)
		return nil
	}
	items, e := s.Store.List()
	if e != nil {
		return writeError(w, r, e)
	}
	if items == nil {
		items = []ReportInfo{}
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.JSON(w, r, http.StatusOK, map[string]any{"items": items})
	return nil
}
