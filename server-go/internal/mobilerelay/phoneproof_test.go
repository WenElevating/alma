package mobilerelay

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPhoneProof(t *testing.T) {
	h := http.Header{}
	h.Set(PhoneProofHeader, "forged")
	markPhone(h, false)
	if h.Get(PhoneProofHeader) != "" {
		t.Fatal("an unmarked tunnel kept the far end's header")
	}
	markPhone(h, true)
	r := httptest.NewRequest("POST", "/api/update/install", nil)
	r.Header = h
	if !FromPhone(r, "") {
		t.Fatal("a phone tunnel's request is not from a phone")
	}
	r.Header = http.Header{}
	r.Header.Set(PhoneProofHeader, "bridge-secret")
	if FromPhone(r, "") || !FromPhone(r, "bridge-secret") {
		t.Fatal("the bridge secret is the only other proof")
	}
	r.Header.Set(PhoneProofHeader, "nope")
	if FromPhone(r, "bridge-secret") {
		t.Fatal("a wrong proof passed")
	}
	r.Header.Del(PhoneProofHeader)
	if FromPhone(r, "") {
		t.Fatal("no header passed with an empty extra")
	}
}

func TestPairingHeader(t *testing.T) {
	// Whatever the far end sent under the name is replaced, for every tunnel.
	h := http.Header{}
	h.Set(PairingHeader, "forged")
	markTunnel(h, false, "")
	if h.Get(PairingHeader) != "" || h.Get(PhoneProofHeader) != "" {
		t.Fatal("an unmarked tunnel kept the far end's headers")
	}
	markTunnel(h, true, "pairing-code-1")
	if PairingFingerprint("pairing-code-1") != h.Get(PairingHeader) {
		t.Fatalf("pairing %q", h.Get(PairingHeader))
	}
	r := httptest.NewRequest("POST", "/api/diagnostics/report", nil)
	r.Header = h
	if !FromPhone(r, "") {
		t.Fatal("a phone tunnel's request is not from a phone")
	}
	// The fingerprint does not carry the code, is stable, and differs per code.
	if f := PairingFingerprint("pairing-code-1"); len(f) != 32 || f == PairingFingerprint("pairing-code-2") || f != PairingFingerprint("pairing-code-1") {
		t.Fatalf("fingerprint %q", f)
	}
	if PairingFingerprint("") != "" {
		t.Fatal("no code, no fingerprint")
	}
	// A phone's tunnel with no code marks the proof only.
	plain := http.Header{}
	markTunnel(plain, true, "")
	r = httptest.NewRequest("POST", "/", nil)
	r.Header = plain
	if plain.Get(PairingHeader) != "" || !FromPhone(r, "") {
		t.Fatal("a tunnel without a code")
	}
	// The team host's tunnel carries its pairing but is not a phone.
	team := http.Header{}
	markTunnel(team, false, "pairing-code-1")
	r = httptest.NewRequest("POST", "/", nil)
	r.Header = team
	if team.Get(PairingHeader) == "" || FromPhone(r, "") {
		t.Fatal("the team host is not a phone")
	}
	// PairingOf reads back only a well-formed mark.
	r = httptest.NewRequest("POST", "/api/diagnostics/report", nil)
	r.Header = h
	if PairingOf(r) != PairingFingerprint("pairing-code-1") {
		t.Fatal("PairingOf")
	}
	r.Header = http.Header{}
	r.Header.Set(PairingHeader, "not-a-fingerprint")
	if PairingOf(r) != "" {
		t.Fatal("a malformed mark was read")
	}
	if PairingOf(httptest.NewRequest("POST", "/", nil)) != "" {
		t.Fatal("no header, no pairing")
	}
}
