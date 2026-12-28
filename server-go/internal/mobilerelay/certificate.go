package mobilerelay

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/yetone/alma/server-go/internal/httpx"
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/relaytrust"
)

var (
	errTrustConflict = errors.New("Relay certificate settings have changed. Refresh before trying again.")
	errTrustE2E      = errors.New("Keep end-to-end encryption enabled or remove the trusted relay certificate first")
)

func (s *Service) certificateRequestDenied(w http.ResponseWriter, r *http.Request) bool {
	if FromPhone(r, "") || r.Header.Get("X-Alma-Device") != "" ||
		(s.Phones != nil && s.Phones.IsPhone != nil && s.Phones.IsPhone(r)) {
		httpx.Error(w, r, http.StatusForbidden, "Only this computer can manage relay certificates")
		return true
	}
	return false
}

func (s *Service) relayHTTP() *http.Client {
	if s.Relay != nil && s.Relay.cfg.RelayHTTP != nil {
		return s.Relay.cfg.RelayHTTP()
	}
	return nil
}

func (s *Service) certificate(w http.ResponseWriter, r *http.Request, b []byte, over bool) error {
	if s.certificateRequestDenied(w, r) {
		return nil
	}
	in, ok := body(r, b, over)
	if !ok {
		httpx.Error(w, r, 400, "Expected relay server URL")
		return nil
	}
	raw, _ := in.Val("serverUrl").(string)
	raw = strings.TrimRight(jsonx.TrimJS(raw), "/")
	ctx, cancel := context.WithTimeout(r.Context(), probeHealthzTimeout)
	defer cancel()
	leaf, trusted, err := relaytrust.Inspect(ctx, s.relayHTTP(), raw)
	if err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, relaytrust.ErrAddress) {
			status = http.StatusBadRequest
		}
		httpx.Error(w, r, status, err.Error())
		return nil
	}
	out := jsonx.NewRecord(5)
	out.Set("serverUrl", raw)
	out.Set("sha256", relaytrust.Fingerprint(leaf))
	out.Set("issuer", leaf.Issuer.String())
	out.Set("expiresAt", leaf.NotAfter.UTC().Format(time.RFC3339))
	out.Set("trusted", trusted)
	httpx.JSON(w, r, 200, out)
	return nil
}

func (s *Service) revokeCertificate(w http.ResponseWriter, r *http.Request, b []byte, over bool) error {
	if s.certificateRequestDenied(w, r) {
		return nil
	}
	in, ok := body(r, b, over)
	if !ok {
		httpx.Error(w, r, 400, "Expected relay address and fingerprint")
		return nil
	}
	return s.mutate(w, r, func(c config, _ *jsonx.Object) []field {
		if c.relayCertSha256 == "" || c.serverURL != in.Val("serverUrl") || c.relayCertSha256 != in.Val("relayCertSha256") {
			return nil
		}
		return []field{{key: "relayCertSha256", undef: true}, {key: "relayCertServerUrl", undef: true}}
	})
}
