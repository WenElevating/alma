// Package relaytrust scopes a user-approved TLS leaf to one custom Alma relay.
// It never changes the shared client's TLS settings or the machine trust store.
package relaytrust

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

var (
	ErrChanged = errors.New("Relay certificate changed. Check its fingerprint before trusting it again.")
	ErrAddress = errors.New("Use a custom HTTPS relay address without credentials, query or fragment")
)

func Address(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || !strings.HasPrefix(raw, "https://") || u.Hostname() == "" || u.User != nil || strings.ContainsAny(raw, "?#\\") || strings.HasSuffix(u.Host, ":") {
		return nil, ErrAddress
	}
	if port := u.Port(); port != "" {
		if p, err := strconv.Atoi(port); err != nil || p < 1 || p > 65535 {
			return nil, ErrAddress
		}
	}
	switch strings.ToLower(strings.TrimRight(u.Hostname(), ".")) {
	case "relay.alma.now", "alma-relay.yetoneful.workers.dev":
		return nil, ErrAddress
	}
	return u, nil
}

func Fingerprint(cert *x509.Certificate) string {
	sum := sha256.Sum256(cert.Raw)
	return hex.EncodeToString(sum[:])
}

func Valid(pin string) bool {
	if len(pin) != 64 || strings.ToLower(pin) != pin {
		return false
	}
	_, err := hex.DecodeString(pin)
	return err == nil
}

// Never carry a pin across a relay change made by another settings writer.
func Stored(relay *jsonx.Object, raw string) string {
	if relay == nil || relay.Val("relayCertServerUrl") != raw {
		return ""
	}
	pin, _ := relay.Val("relayCertSha256").(string)
	return pin
}

func transport(base *http.Client, req *http.Request) (*http.Transport, error) {
	rt := http.DefaultTransport
	if base != nil && base.Transport != nil {
		rt = base.Transport
	}
	var t *http.Transport
	switch v := rt.(type) {
	case interface {
		CloneForRequest(*http.Request) *http.Transport
	}:
		t = v.CloneForRequest(req)
	case *http.Transport:
		t = v.Clone()
	default:
		return nil, errors.New("unsupported relay transport")
	}
	if t.DialTLSContext != nil || t.DialTLS != nil {
		return nil, errors.New("custom TLS dialer cannot enforce relay certificate trust")
	}
	if t.TLSClientConfig == nil {
		t.TLSClientConfig = &tls.Config{}
	}
	if t.TLSClientConfig.InsecureSkipVerify {
		return nil, errors.New("relay requires TLS verification")
	}
	// Never send a client certificate or reuse a session from another origin.
	t.TLSClientConfig.Certificates = nil
	t.TLSClientConfig.GetClientCertificate = nil
	t.TLSClientConfig.ClientSessionCache = nil
	t.TLSClientConfig.ServerName = req.URL.Hostname()
	t.DisableKeepAlives = true
	return t, nil
}

// A verified handshake stops here, before the first HTTP byte. For an
// untrusted issuer, Go returns the peer chain on CertificateVerificationError.
type inspected struct{ leaf *x509.Certificate }

func (*inspected) Error() string { return "relay certificate inspected" }

func Inspect(ctx context.Context, base *http.Client, raw string) (*x509.Certificate, bool, error) {
	u, err := Address(raw)
	if err != nil {
		return nil, false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, raw, nil)
	if err != nil {
		return nil, false, ErrAddress
	}
	t, err := transport(base, req)
	if err != nil {
		return nil, false, err
	}
	t.TLSClientConfig.VerifyConnection = func(cs tls.ConnectionState) error {
		return &inspected{cs.PeerCertificates[0]}
	}
	res, err := t.RoundTrip(req)
	if res != nil {
		res.Body.Close()
	}
	var ok *inspected
	if errors.As(err, &ok) {
		return ok.leaf, true, nil
	}
	var invalid *tls.CertificateVerificationError
	if !errors.As(err, &invalid) || len(invalid.UnverifiedCertificates) == 0 {
		if err == nil {
			err = errors.New("no relay certificate received")
		}
		return nil, false, err
	}
	leaf := invalid.UnverifiedCertificates[0]
	// Even with explicit consent the name, lifetime and server EKU must match.
	if _, err = leaf.Verify(x509.VerifyOptions{DNSName: u.Hostname(), Roots: leafPool(leaf)}); err != nil {
		return nil, false, &tls.CertificateVerificationError{UnverifiedCertificates: invalid.UnverifiedCertificates, Err: err}
	}
	return leaf, false, nil
}

func leafPool(leaf *x509.Certificate) *x509.CertPool {
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	return roots
}

type pinnedTransport struct {
	base         *http.Client
	address, pin string
	leaf         atomic.Pointer[x509.Certificate]
}

// Client is used for the relay socket and its HTTP endpoints. Only the public
// fingerprint is persisted. Fetch the leaf on first use, then let Go verify it
// as the sole trust anchor on every connection, including reconnects.
func Client(base *http.Client, address, pin string) *http.Client {
	if pin == "" {
		return base
	}
	return &http.Client{
		Transport:     &pinnedTransport{base: base, address: address, pin: pin},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func (p *pinnedTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	u, err := Address(p.address)
	if err != nil || !Valid(p.pin) || req.URL.Scheme != "https" || req.URL.User != nil ||
		!strings.EqualFold(req.URL.Host, u.Host) || (req.Host != "" && !strings.EqualFold(req.Host, u.Host)) {
		return nil, ErrAddress
	}
	leaf := p.leaf.Load()
	if leaf == nil {
		leaf, _, err = Inspect(req.Context(), p.base, p.address)
		if err != nil {
			return nil, err
		}
		if Fingerprint(leaf) != p.pin {
			return nil, ErrChanged
		}
		p.leaf.Store(leaf)
	}
	t, err := transport(p.base, req)
	if err != nil {
		return nil, err
	}
	t.TLSClientConfig.RootCAs = leafPool(leaf)
	t.TLSClientConfig.VerifyConnection = func(cs tls.ConnectionState) error {
		if !leaf.Equal(cs.PeerCertificates[0]) {
			return ErrChanged
		}
		return nil
	}
	return t.RoundTrip(req)
}
