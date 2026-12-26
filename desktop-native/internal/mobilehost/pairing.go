package mobilehost

// Owner-side pairing client for the mobile.v1 host: the desktop settings page
// opens pairing windows, reads pending phone requests, approves/rejects them
// and lists/revokes paired devices without opening the browser panel.
//
// Every call goes over the host's loopback HTTP API with the owner token in
// <DataDir>/owner-token.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// PairingQr is the QR payload from ui/contract.ts PairingQr.
type PairingQr struct {
	Version   int    `json:"version"`
	Endpoint  string `json:"endpoint,omitempty"`
	Relay     string `json:"relay,omitempty"`
	PairingID string `json:"pairing_id"`
	Challenge string `json:"challenge"`
	ExpiresAt int64  `json:"expires_at"`
	TLSFp     string `json:"tls_fp,omitempty"`
}

// PairingDescriptor is one open pairing window from openPairing.
type PairingDescriptor struct {
	PairingID   string    `json:"pairing_id"`
	ExpiresAt   int64     `json:"expires_at"`
	TTLMs       int64     `json:"ttl_ms,omitempty"`
	ManualCode  string    `json:"manual_code"`
	ConfirmCode string    `json:"confirm_code"`
	Challenge   string    `json:"challenge"`
	Qr          PairingQr `json:"qr"`
}

// URI renders the pairing window as the dsh-pair://v1 URI the phone scans.
// Key names and query encoding match ui/pairing-uri.ts.
func (d *PairingDescriptor) URI() string {
	q := d.Qr
	values := url.Values{}
	if q.Endpoint != "" {
		values.Set("endpoint", q.Endpoint)
	}
	if q.Relay != "" {
		values.Set("relay", q.Relay)
	}
	values.Set("pairing_id", q.PairingID)
	values.Set("challenge", q.Challenge)
	values.Set("expires_at", strconv.FormatInt(q.ExpiresAt, 10))
	if q.TLSFp != "" {
		values.Set("tls_fp", q.TLSFp)
	}
	return "dsh-pair://v1?" + values.Encode()
}

// PendingPairing is one phone request waiting for the owner's decision.
type PendingPairing struct {
	RequestID   string `json:"request_id"`
	Name        string `json:"name"`
	Fingerprint string `json:"fingerprint"`
	ExpiresAt   int64  `json:"expires_at"`
}

// PairedDevice is one active device grant.
type PairedDevice struct {
	DeviceID       string   `json:"device_id"`
	Name           string   `json:"name"`
	Scopes         []string `json:"scopes"`
	WorkspaceIDs   []string `json:"workspace_ids"`
	WorkspaceScope string   `json:"workspace_scope,omitempty"`
	CreatedAt      int64    `json:"created_at"`
}

// ownerCall runs one owner-only mobile.v1 RPC against the loopback host.
func (h *Host) ownerCall(ctx context.Context, method string, request any, out any) error {
	st := h.Status()
	if (st.State != "running" && st.State != "degraded") || st.URL == "" {
		return errors.New("mobile host is not running")
	}
	tokenBytes, err := os.ReadFile(filepath.Join(h.opts.DataDir, "owner-token"))
	if err != nil {
		return fmt.Errorf("read owner token: %w", err)
	}
	args := map[string]any{}
	if request != nil {
		args["request"] = request
	}
	payload, err := json.Marshal(map[string]any{
		"type":   "client-request",
		"rpcId":  "alma-settings",
		"method": "mobile.v1/" + method,
		"payload": map[string]any{
			"args": args,
		},
	})
	if err != nil {
		return fmt.Errorf("%s: encode request: %w", method, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, st.URL+"/dsh-remote/api/mobile.v1/"+method, bytes.NewReader(payload))
	if err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tokenBytes)))
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.client.Do(req)
	if err != nil {
		return fmt.Errorf("%s: %w", method, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return fmt.Errorf("%s: read response: %w", method, err)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: HTTP %d", method, resp.StatusCode)
	}
	var envelope struct {
		Result struct {
			Ok    bool            `json:"ok"`
			Value json.RawMessage `json:"value"`
			Error *struct {
				Code string `json:"code"`
			} `json:"error"`
		} `json:"result"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return fmt.Errorf("%s: bad response: %w", method, err)
	}
	if !envelope.Result.Ok {
		code := "UNKNOWN"
		if envelope.Result.Error != nil && envelope.Result.Error.Code != "" {
			code = envelope.Result.Error.Code
		}
		return fmt.Errorf("%s failed: %s", method, code)
	}
	if out != nil && len(envelope.Result.Value) > 0 {
		if err := json.Unmarshal(envelope.Result.Value, out); err != nil {
			return fmt.Errorf("%s: decode value: %w", method, err)
		}
	}
	return nil
}

// panelEndpoint reads /panel/session's device-reachable LAN endpoint.
func (h *Host) panelEndpoint(ctx context.Context) (string, error) {
	st := h.Status()
	if (st.State != "running" && st.State != "degraded") || st.URL == "" {
		return "", errors.New("mobile host is not running")
	}
	var session struct{ Endpoint string }
	err := h.ownerHTTP(ctx, http.MethodGet, st.URL+"/panel/session", nil, &session)
	return session.Endpoint, err
}

// ownerHTTP authenticates local administration independently from device requests.
func (h *Host) ownerHTTP(ctx context.Context, method, endpoint string, body io.Reader, out any) error {
	token, err := os.ReadFile(filepath.Join(h.opts.DataDir, "owner-token"))
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(token)))
	resp, err := h.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("mobile control returned HTTP %d", resp.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 65536)).Decode(out)
}

// PanelURL issues a one-use bootstrap credential only in response to a click.
func (h *Host) PanelURL() string {
	base := h.Status().URL
	if base == "" {
		return ""
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var grant struct{ Ticket string }
	if h.ownerHTTP(ctx, http.MethodPost, base+"/panel/ticket", nil, &grant) != nil || grant.Ticket == "" {
		return ""
	}
	return base + "/panel#ticket=" + url.QueryEscape(grant.Ticket)
}

// Control exposes only desktop administration operations used by MyGo.
func (h *Host) Control(ctx context.Context, method string, input, out any) error {
	switch method {
	case "ownerApprovalPolicy", "ownerSetApprovalPolicy", "ownerWorkspaces", "ownerTunnel", "ownerProbeTunnel", "ownerSetTunnel", "approvePairing", "updateDeviceGrants", "diagnostics", "ownerLogs":
		return h.ownerCall(ctx, method, input, out)
	default:
		return errors.New("unsupported desktop operation")
	}
}

// OpenPairing opens a fresh pairing window carrying this computer's LAN
// endpoint. Opening a window invalidates earlier open (unused) windows, so
// callers only refresh when the current one is missing or about to expire.
func (h *Host) OpenPairing(ctx context.Context) (*PairingDescriptor, error) {
	endpoint, err := h.panelEndpoint(ctx)
	if err != nil {
		return nil, err
	}
	request := map[string]any{}
	if endpoint != "" {
		request["endpoint"] = endpoint
	}
	var descriptor PairingDescriptor
	if err := h.ownerCall(ctx, "openPairing", request, &descriptor); err != nil {
		return nil, err
	}
	return &descriptor, nil
}

// PendingPairings lists phone pairing requests waiting for the owner.
func (h *Host) PendingPairings(ctx context.Context) ([]PendingPairing, error) {
	var result struct {
		Items []PendingPairing `json:"items"`
	}
	if err := h.ownerCall(ctx, "pendingPairings", nil, &result); err != nil {
		return nil, err
	}
	return result.Items, nil
}

// ApprovePairing approves a pending request with the given permission preset
// ("full", "chat" or "read") over all workspaces.
func (h *Host) ApprovePairing(ctx context.Context, requestID, preset string) error {
	return h.ownerCall(ctx, "approvePairing", map[string]any{
		"request_id":      requestID,
		"preset":          preset,
		"workspace_scope": "all",
	}, nil)
}

// RejectPairing rejects a pending request.
func (h *Host) RejectPairing(ctx context.Context, requestID string) error {
	return h.ownerCall(ctx, "rejectPairing", map[string]any{"request_id": requestID}, nil)
}

// Devices lists active paired devices.
func (h *Host) Devices(ctx context.Context) ([]PairedDevice, error) {
	var result struct {
		Items []PairedDevice `json:"items"`
	}
	if err := h.ownerCall(ctx, "devices", nil, &result); err != nil {
		return nil, err
	}
	return result.Items, nil
}

// RevokeDevice revokes one paired device's grant.
func (h *Host) RevokeDevice(ctx context.Context, deviceID string) error {
	return h.ownerCall(ctx, "revokeDevice", map[string]any{"device_id": deviceID}, nil)
}
