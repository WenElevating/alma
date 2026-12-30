// Package umengpush sends Android notifications through Umeng U-Push's
// msgapi protocol: appKey + App Master Secret + MD5 sign.
//
// It is the Go half of electron/umeng-push.ts. The payload field order and
// the signature are shared with Node (umengpush_test.go pins the same golden
// as umeng-push.test.ts). The secret comes from <dataDir>/umeng-push.json
// (or ALMA_UMENG_PUSH_CONFIG); missing config disables sending without
// failing registration.
package umengpush

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// Endpoint is the Umeng U-Push server send API.
	DefaultEndpoint = "https://msgapi.umeng.com/api/send"
	// ConfigFile is the local credentials file inside the Alma data dir.
	ConfigFile = "umeng-push.json"
	// MaxTokens is the listcast limit per request.
	MaxTokens   = 500
	description = "Alma notification"
)

// Config is the local Umeng server credential.
type Config struct {
	AppKey          string `json:"appKey"`
	AppMasterSecret string `json:"appMasterSecret"`
}

// Message is the provider-neutral notification MobilePush sends.
type Message struct {
	Title     string
	Body      string
	Kind      string
	ThreadID  string
	Data      map[string]string
	Quiet     bool
	Mac       string
	DesktopID string
	ExpiresAt time.Time
}

// ExtraField is one key/value in the Umeng payload extra map, in order.
type ExtraField struct {
	Key   string
	Value string
}

// Extras marshals as a JSON object in slice order (reserved keys first, then
// data keys sorted) so Node and Go produce byte-identical payloads.
type Extras []ExtraField

func (e Extras) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	buf.WriteByte('{')
	for i, kv := range e {
		if i > 0 {
			buf.WriteByte(',')
		}
		k, err := json.Marshal(kv.Key)
		if err != nil {
			return nil, err
		}
		v, err := json.Marshal(kv.Value)
		if err != nil {
			return nil, err
		}
		buf.Write(k)
		buf.WriteByte(':')
		buf.Write(v)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// Body is the legacy msgapi Android notification body.
type Body struct {
	Ticker      string `json:"ticker"`
	Title       string `json:"title"`
	Text        string `json:"text"`
	AfterOpen   string `json:"after_open"`
	PlaySound   string `json:"play_sound"`
	PlayVibrate string `json:"play_vibrate"`
	PlayLights  string `json:"play_lights"`
}

// Payload is the msgapi payload object.
type Payload struct {
	DisplayType string `json:"display_type"`
	Body        Body   `json:"body"`
	Extra       Extras `json:"extra"`
}

// Policy caps offline retention for completion notifications.
type Policy struct {
	ExpireTime string `json:"expire_time"`
}

// Request is the whole request body posted to msgapi.
type Request struct {
	AppKey         string  `json:"appkey"`
	Timestamp      string  `json:"timestamp"`
	Type           string  `json:"type"`
	DeviceTokens   string  `json:"device_tokens"`
	Payload        Payload `json:"payload"`
	ProductionMode string  `json:"production_mode"`
	Description    string  `json:"description"`
	Policy         *Policy `json:"policy,omitempty"`
}

// BuildPayload builds the payload mobile servers send; mirrors buildUmengPayload.
func BuildPayload(msg Message) Payload {
	quiet := msg.Quiet
	play := "true"
	if quiet {
		play = "false"
	}
	extra := make(Extras, 0, 4+len(msg.Data))
	extra = append(extra, ExtraField{"threadId", msg.ThreadID}, ExtraField{"kind", msg.Kind})
	if msg.DesktopID != "" {
		extra = append(extra, ExtraField{"desktopId", msg.DesktopID})
	}
	if msg.Mac != "" {
		extra = append(extra, ExtraField{"mac", msg.Mac})
	}
	keys := make([]string, 0, len(msg.Data))
	for k := range msg.Data {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		switch k {
		case "threadId", "kind", "desktopId", "mac":
			continue
		}
		extra = append(extra, ExtraField{k, msg.Data[k]})
	}
	return Payload{
		DisplayType: "notification",
		Body: Body{
			Ticker:      msg.Title,
			Title:       msg.Title,
			Text:        msg.Body,
			AfterOpen:   "go_app",
			PlaySound:   play,
			PlayVibrate: play,
			PlayLights:  play,
		},
		Extra: extra,
	}
}

// BuildRequest builds the whole msgapi request; mirrors buildUmengRequest.
func BuildRequest(msg Message, tokens []string, appKey, timestamp string) Request {
	kind := "unicast"
	if len(tokens) > 1 {
		kind = "listcast"
	}
	var policy *Policy
	if !msg.ExpiresAt.IsZero() {
		// U-Push timestamps use China Standard Time, independent of host zone.
		policy = &Policy{ExpireTime: msg.ExpiresAt.In(time.FixedZone("CST", 8*3600)).Format("2006-01-02 15:04:05")}
	}
	return Request{
		Policy:         policy,
		AppKey:         appKey,
		Timestamp:      timestamp,
		Type:           kind,
		DeviceTokens:   strings.Join(tokens, ","),
		Payload:        BuildPayload(msg),
		ProductionMode: "true",
		Description:    description,
	}
}

// Sign is signUmengRequest: md5("POST" + url + rawBody + appMasterSecret).
func Sign(endpoint, rawBody, appMasterSecret string) string {
	sum := md5.Sum([]byte("POST" + endpoint + rawBody + appMasterSecret))
	return hex.EncodeToString(sum[:])
}

// Marshal encodes JSON the way JSON.stringify does for our payload (no HTML
// escaping, no trailing newline).
func Marshal(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// ConfigPath is the local config path: ALMA_UMENG_PUSH_CONFIG or
// <dataDir>/umeng-push.json.
func ConfigPath(dataDir string) string {
	if v := strings.TrimSpace(os.Getenv("ALMA_UMENG_PUSH_CONFIG")); v != "" {
		return v
	}
	if dataDir == "" {
		return ""
	}
	return filepath.Join(dataDir, ConfigFile)
}

// LoadConfig reads the local credential; nil when missing or incomplete.
func LoadConfig(dataDir string) *Config {
	file := ConfigPath(dataDir)
	if file == "" {
		return nil
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil
	}
	cfg.AppKey = strings.TrimSpace(cfg.AppKey)
	cfg.AppMasterSecret = strings.TrimSpace(cfg.AppMasterSecret)
	if cfg.AppKey == "" || cfg.AppMasterSecret == "" {
		return nil
	}
	return &cfg
}

// EndpointFromEnv is umengPushEndpoint: ALMA_UMENG_PUSH_ENDPOINT or the
// production msgapi URL.
func EndpointFromEnv() string {
	if v := strings.TrimSpace(os.Getenv("ALMA_UMENG_PUSH_ENDPOINT")); v != "" {
		return v
	}
	return DefaultEndpoint
}

// Sender queues Umeng sends without blocking callers (the turn-end path) and
// delivers them on bounded concurrent workers. No retries: a retried push can
// buzz the phone twice.
type Sender struct {
	Config    *Config
	Endpoint  string
	Client    *http.Client
	Now       func() time.Time
	MaxTokens int
	Workers   int
	Timeout   time.Duration
	Logf      func(format string, args ...any)

	mu      sync.Mutex
	queue   []func()
	active  int
	waiters []chan struct{}
	warned  bool
}

// Configured reports whether a send can actually leave this process.
func (s *Sender) Configured() bool {
	return s != nil && s.Config != nil && s.Config.AppKey != "" && s.Config.AppMasterSecret != ""
}

// Enqueue schedules a push to tokens for msg. It never blocks on the network
// and never panics; an unconfigured sender logs once and drops.
func (s *Sender) Enqueue(tokens []string, msg Message) {
	if s == nil || len(tokens) == 0 {
		return
	}
	if !s.Configured() {
		s.mu.Lock()
		warn := !s.warned
		s.warned = true
		s.mu.Unlock()
		if warn {
			s.logf("[UmengPush] umeng-push.json is not configured; skipping phone pushes")
		}
		return
	}
	max := s.MaxTokens
	if max <= 0 || max > MaxTokens {
		max = MaxTokens
	}
	for i := 0; i < len(tokens); i += max {
		end := i + max
		if end > len(tokens) {
			end = len(tokens)
		}
		chunk := append([]string(nil), tokens[i:end]...)
		s.mu.Lock()
		s.queue = append(s.queue, func() { s.sendChunk(context.Background(), chunk, msg) })
		s.mu.Unlock()
	}
	s.pump()
}

// WaitIdle waits until every queued request finished (tests/shutdown).
func (s *Sender) WaitIdle() {
	s.mu.Lock()
	if s.active == 0 && len(s.queue) == 0 {
		s.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	s.waiters = append(s.waiters, ch)
	s.mu.Unlock()
	<-ch
}

func (s *Sender) pump() {
	for {
		s.mu.Lock()
		workers := s.Workers
		if workers <= 0 {
			workers = 2
		}
		if s.active >= workers || len(s.queue) == 0 {
			s.mu.Unlock()
			return
		}
		job := s.queue[0]
		s.queue = s.queue[1:]
		s.active++
		s.mu.Unlock()
		go func() {
			defer func() {
				if r := recover(); r != nil {
					s.logf("[UmengPush] send panic: %v", r)
				}
				s.mu.Lock()
				s.active--
				if s.active == 0 && len(s.queue) == 0 {
					for _, ch := range s.waiters {
						close(ch)
					}
					s.waiters = nil
				}
				s.mu.Unlock()
				s.pump()
			}()
			job()
		}()
	}
}

func (s *Sender) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

func (s *Sender) logf(format string, args ...any) {
	if s.Logf != nil {
		s.Logf(format, args...)
		return
	}
	fmt.Printf(format+"\n", args...)
}

// Result separates explicit rejection from timeouts whose acceptance is unknown.
type Result struct {
	State     string
	ID        string
	Retryable bool
}

func (s *Sender) SendCompletion(ctx context.Context, token string, msg Message) Result {
	return s.sendChunk(ctx, []string{token}, msg)
}

func (s *Sender) sendChunk(parent context.Context, tokens []string, msg Message) (result Result) {
	result.State = "unknown"
	cfg := s.Config
	if cfg == nil {
		return
	}
	endpoint := s.Endpoint
	if endpoint == "" {
		endpoint = EndpointFromEnv()
	}
	req := BuildRequest(msg, tokens, cfg.AppKey, fmt.Sprintf("%d", s.now().Unix()))
	body, err := Marshal(req)
	if err != nil {
		s.logf("[UmengPush] encode failed: %v", err)
		return
	}
	sign := Sign(endpoint, string(body), cfg.AppMasterSecret)
	sep := "?"
	if strings.Contains(endpoint, "?") {
		sep = "&"
	}
	timeout := s.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+sep+"sign="+sign, bytes.NewReader(body))
	if err != nil {
		s.logf("[UmengPush] send failed: %T", err)
		return
	}
	httpReq.Header.Set("Content-Type", "application/json")
	client := s.Client
	if client == nil {
		client = &http.Client{}
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		// Failure to establish a connection is safe to retry. Once the body
		// might have been sent, a missing response leaves acceptance unknown.
		var op *net.OpError
		if errors.As(err, &op) && op.Op == "dial" && parent.Err() == nil {
			result = Result{State: "rejected", Retryable: true}
		}
		s.logf("[UmengPush] send failed: %T", err)
		return
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	var parsed struct {
		Ret  string          `json:"ret"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		s.logf("[UmengPush] send unconfirmed (HTTP %d)", resp.StatusCode)
		return
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || parsed.Ret != "SUCCESS" {
		if parsed.Ret == "FAIL" {
			result.State = "rejected"
			result.Retryable = resp.StatusCode == 429 || resp.StatusCode >= 500
			s.logf("[UmengPush] send rejected: FAIL (HTTP %d)", resp.StatusCode)
		} else {
			s.logf("[UmengPush] send unconfirmed (HTTP %d)", resp.StatusCode)
		}
		return
	}
	var data struct {
		ID string `json:"msg_id"`
	}
	if json.Unmarshal(parsed.Data, &data) == nil && len(data.ID) <= 128 {
		result.ID = data.ID
	}
	s.logf("[UmengPush] notification queued (devices: %d)", len(tokens))
	result.State = "accepted"
	return
}
