package relaytrust

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestTrustIsScopedAndNeverRedirects(t *testing.T) {
	var sent atomic.Int32
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { sent.Add(1) }))
	defer target.Close()
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, target.URL, http.StatusFound) }))
	defer origin.Close()
	leaf, trusted, err := Inspect(context.Background(), origin.Client(), origin.URL)
	if err != nil || !trusted || !leaf.Equal(origin.Certificate()) {
		t.Fatalf("ordinary TLS preview: %v, trusted %v", err, trusted)
	}
	// httptest deliberately serves the same certificate on the other port.
	client := Client(origin.Client(), origin.URL, Fingerprint(leaf))
	res, err := client.Get(origin.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 302 || sent.Load() != 0 {
		t.Fatal("followed a redirect")
	}
	for _, bad := range []string{target.URL, strings.Replace(origin.URL, "https:", "http:", 1)} {
		if _, err = client.Get(bad); !errors.Is(err, ErrAddress) {
			t.Errorf("allowed wrong destination %s: %v", bad, err)
		}
	}
	wrong := Client(origin.Client(), origin.URL, strings.Repeat("0", 64))
	if _, err = wrong.Get(origin.URL); !errors.Is(err, ErrChanged) {
		t.Fatalf("accepted different system-trusted leaf: %v", err)
	}
}

func makeLeaf(t *testing.T, ip string, end time.Time, usage x509.ExtKeyUsage) *tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: end,
		IPAddresses: []net.IP{net.ParseIP(ip)}, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{usage}}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key, Leaf: leaf}
}

func TestTrustRequiresCurrentServerLeaf(t *testing.T) {
	valid := time.Now().Add(time.Hour)
	var current atomic.Pointer[tls.Certificate]
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))
	srv.TLS = &tls.Config{GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
		return &tls.Config{Certificates: []tls.Certificate{*current.Load()}}, nil
	}}
	srv.StartTLS()
	defer srv.Close()
	// httptest adds a default leaf when Certificates is empty. Select our
	// exact fixture for every ClientHello, including IP handshakes without SNI.
	for _, leaf := range []*tls.Certificate{
		makeLeaf(t, "127.0.0.2", valid, x509.ExtKeyUsageServerAuth),
		makeLeaf(t, "127.0.0.1", time.Now().Add(-time.Minute), x509.ExtKeyUsageServerAuth),
		makeLeaf(t, "127.0.0.1", valid, x509.ExtKeyUsageClientAuth),
	} {
		current.Store(leaf)
		var certErr *tls.CertificateVerificationError
		if _, _, err := Inspect(context.Background(), nil, srv.URL); !errors.As(err, &certErr) {
			t.Fatalf("unusable cert should return a certificate verification error: %v", err)
		}
		if _, err := Client(nil, srv.URL, Fingerprint(leaf.Leaf)).Get(srv.URL); err == nil {
			t.Fatal("accepted wrong host, expired or client-only cert")
		}
	}
	good := makeLeaf(t, "127.0.0.1", valid, x509.ExtKeyUsageServerAuth)
	current.Store(good)
	client := Client(nil, srv.URL, Fingerprint(good.Leaf))
	res, err := client.Get(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	current.Store(makeLeaf(t, "127.0.0.1", valid, x509.ExtKeyUsageServerAuth))
	if _, err = client.Get(srv.URL); err == nil {
		t.Fatal("new certificate accepted after reconnect")
	}
}
