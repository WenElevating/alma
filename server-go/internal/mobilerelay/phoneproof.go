package mobilerelay

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"regexp"
)

// PhoneProofHeader marks a request a paired phone's tunnel carried to the
// local server. Its value is a secret of this process, so only the tunnels
// can set it: a local script that POSTs to 127.0.0.1 cannot. Routes that
// treat a phone's tap as the user's own (updatehost's install) check it
// with FromPhone. The team host's tunnels never set it.
const PhoneProofHeader = "X-Alma-Phone-Proof"

// PairingHeader says which pairing a tunneled request came through: the
// fingerprint of the pairing code (PairingFingerprint), so a route can tell
// one phone's tunnel from another's without trusting anything the phone
// sent. Only a tunnel that knows its code sets it (markTunnel); the team
// host's tunnels never do. Trust it only behind FromPhone.
const PairingHeader = "X-Alma-Pairing"

var phoneProof = func() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "" // FromPhone never matches an empty proof
	}
	return hex.EncodeToString(b)
}()

// markPhone is markTunnel for a tunnel with no pairing to attest.
func markPhone(h http.Header, phone bool) {
	markTunnel(h, phone, "")
}

// markTunnel sets what a tunneled request carries, over whatever the far
// end sent under those names: the proof, when this is a phone's tunnel, and
// the pairing identity when the tunnel knows its pairing code.
func markTunnel(h http.Header, phone bool, pairing string) {
	h.Del(PhoneProofHeader)
	h.Del(PairingHeader)
	if phone && phoneProof != "" {
		h.Set(PhoneProofHeader, phoneProof)
	}
	if p := PairingFingerprint(pairing); p != "" {
		h.Set(PairingHeader, p)
	}
}

// FromPhone reports whether r came through a paired phone's tunnel: it
// carries this process's proof, or extra (the bridge secret Node's
// LAN-direct responder sends, when set).
func FromPhone(r *http.Request, extra string) bool {
	v := r.Header.Get(PhoneProofHeader)
	if v == "" {
		return false
	}
	for _, want := range []string{phoneProof, extra} {
		if want != "" && subtle.ConstantTimeCompare([]byte(v), []byte(want)) == 1 {
			return true
		}
	}
	return false
}

var pairingShape = regexp.MustCompile(`^[a-f0-9]{32}$`)

// PairingFingerprint is what stands for a pairing code on the wire: a
// third of its sha256, which cannot be turned back into the code. Empty
// for no code.
func PairingFingerprint(code string) string {
	if code == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(code))
	return hex.EncodeToString(sum[:])[:32]
}

// PairingOf is the pairing r came through, "" when it is not a phone's
// tunnel or the tunnel had no code.
func PairingOf(r *http.Request) string {
	v := r.Header.Get(PairingHeader)
	if !pairingShape.MatchString(v) {
		return ""
	}
	return v
}
