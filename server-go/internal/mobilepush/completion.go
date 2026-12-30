package mobilepush

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"log"
	"time"

	"github.com/yetone/alma/server-go/internal/completionqueue"
	"github.com/yetone/alma/server-go/internal/umengpush"
)

// CompletionRoute overrides activity suppression for Umeng only. Relay still
// obeys its original activity and preview rules.
type CompletionRoute struct {
	TurnID string
	Relay  bool
}

const completionTTL = 15 * time.Minute

func completionKey(d device) string {
	id := "token:" + d.token
	if d.deviceID != nil && *d.deviceID != "" {
		id = "device:" + *d.deviceID
	}
	hash := sha256.Sum256([]byte(id))
	return hex.EncodeToString(hash[:])
}

func (s *Sender) completionDesktop() string {
	if s.DesktopID == nil {
		return ""
	}
	return s.DesktopID()
}

func (s *Sender) wakeChannel() chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.completionWake == nil {
		s.completionWake = make(chan struct{}, 1)
	}
	return s.completionWake
}

func (s *Sender) enqueueCompletion(ctx context.Context, db *sql.DB, d device, c Content) error {
	if !s.Umeng.Configured() {
		return nil
	}
	result, err := db.ExecContext(ctx, completionqueue.SQL["enqueue"], s.completionDesktop(), completionKey(d), c.ThreadID, c.Completion.TurnID, s.now().UnixMilli(), d.prefs().Batch*60000)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		log.Print("[CompletionPush] duplicate")
		return nil
	}
	log.Print("[CompletionPush] queued")
	select {
	case s.wakeChannel() <- struct{}{}:
	default:
	}
	return nil
}

// RunCompletions wakes on enqueue and on boot. A slow, bounded rescan also
// recovers scheduled retries when the lazy Node process has gone to sleep.
func (s *Sender) RunCompletions(ctx context.Context) {
	wake := s.wakeChannel()
	for ctx.Err() == nil {
		wait, err := s.drainCompletions(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("[CompletionPush] queue unavailable: %v", err)
			wait = 5 * time.Second
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-wake:
			timer.Stop()
		case <-timer.C:
		}
	}
}

type completionJob struct {
	id, created           int64
	device, thread, state string
	attempts              int
}

// One worker per process. Never hold a write transaction over the network.
// A crash after claim is ambiguous, so stale claims become unknown, not queued.
func (s *Sender) drainCompletions(ctx context.Context) (time.Duration, error) {
	db := s.DB()
	if db == nil || !s.Umeng.Configured() {
		return time.Minute, nil
	}
	desktop := s.completionDesktop()
	q := completionqueue.SQL
	start := s.now()
	if !start.Before(s.cleanAt) {
		for _, op := range []struct {
			name string
			age  time.Duration
		}{{"expire", completionTTL}, {"interrupted", time.Minute}, {"prune", 24 * time.Hour}} {
			if _, err := db.ExecContext(ctx, q[op.name], start.Add(-op.age).UnixMilli()); err != nil {
				return 0, err
			}
		}
		s.cleanAt = start.Add(time.Minute)
	}
	for i := 0; i < 32; i++ {
		now := s.now()
		var due sql.NullInt64
		if err := db.QueryRowContext(ctx, q["next"], desktop).Scan(&due); err != nil {
			return 0, err
		}
		if !due.Valid {
			return time.Minute, nil
		}
		if wait := time.UnixMilli(due.Int64).Sub(now); wait > 0 {
			return min(wait, time.Minute), nil
		}
		var j completionJob
		err := db.QueryRowContext(ctx, q["claim"], now.UnixMilli(), desktop, now.UnixMilli()).Scan(&j.id, &j.device, &j.thread, &j.created, &j.attempts, &j.state)
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return 0, err
		}
		if j.state == "batched" {
			continue
		}
		result := s.deliverCompletion(ctx, db, j)
		finished := s.now()
		next := finished
		delay := 30 * time.Second
		if j.attempts == 1 {
			delay = 5 * time.Second
		}
		if result.Retryable && j.attempts < 3 && finished.Add(delay).Before(time.UnixMilli(j.created).Add(completionTTL)) {
			result.State = "queued"
			next = finished.Add(delay)
		}
		_, err = db.ExecContext(ctx, q["finish"], result.State, finished.UnixMilli(), next.UnixMilli(), sql.NullString{String: result.ID, Valid: result.ID != ""}, j.id)
		if err != nil {
			return 0, err
		}
		log.Printf("[CompletionPush] state=%s attempt=%d ms=%d", result.State, j.attempts, finished.Sub(now).Milliseconds())
	}
	return 0, nil
}

func (s *Sender) deliverCompletion(ctx context.Context, db *sql.DB, j completionJob) umengpush.Result {
	expires := time.UnixMilli(j.created).Add(completionTTL)
	if !s.now().Before(expires) {
		return umengpush.Result{State: "expired"}
	}
	devs, err := devices(ctx, db)
	if err != nil {
		return umengpush.Result{State: "skipped", Retryable: true}
	}
	// Resolve after claim. A phone may have rotated tokens, disabled alerts
	// or been unpaired while the desktop was shut down.
	c := Content{ThreadID: j.thread, Kind: "reply", Title: "Alma", Body: "Reply complete"}
	for _, d := range devs {
		if d.provider != "umeng" || completionKey(d) != j.device {
			continue
		}
		p := d.prefs()
		if route(p, c) == "drop" || (s.Mute != nil && s.Mute(ctx, c)) {
			break
		}
		switch p.Lang {
		case "zh":
			c.Body = "会话已完成"
		case "ja":
			c.Body = "返信が完了しました"
		}
		msg := s.umengMessage(c, !p.Sound)
		msg.ExpiresAt = expires
		return s.Umeng.SendCompletion(ctx, d.token, msg)
	}
	return umengpush.Result{State: "skipped"}
}
