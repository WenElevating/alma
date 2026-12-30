package threadshttp

import (
	"testing"

	"github.com/yetone/alma/server-go/internal/jsonx"
)

func mustObj(t *testing.T, raw string) *jsonx.Object {
	t.Helper()
	o, err := jsonx.Parse([]byte(raw))
	if err != nil {
		t.Fatalf("parse %s: %v", raw, err)
	}
	obj, ok := jsonx.AsObject(o)
	if !ok {
		t.Fatalf("not object: %s", raw)
	}
	return obj
}

func TestStoredUsageNativeCompactionAndNewerTurns(t *testing.T) {
	type pair struct {
		r effRow
		m any
	}
	nativeRow := func(t *testing.T, id string) pair {
		meta := mustObj(t, `{"isCompactionIndicator":true,"compactionNative":true,"compactedTokens":10958}`)
		u := jsonx.NewObject()
		u.Set("id", id)
		u.Set("metadata", meta)
		return pair{effRow{id: id, role: "assistant", meta: meta}, u}
	}
	assistantRow := func(t *testing.T, id, metaRaw string) pair {
		meta := mustObj(t, metaRaw)
		u := jsonx.NewObject()
		u.Set("id", id)
		u.Set("metadata", meta)
		return pair{effRow{id: id, role: "assistant", meta: meta}, u}
	}
	run := func(t *testing.T, list []pair) (float64, bool) {
		rows := make([]effRow, len(list))
		msgs := make([]any, len(list))
		for i, p := range list {
			rows[i], msgs[i] = p.r, p.m
		}
		tok, _, ok, err := storedUsage(rows, msgs)
		if err != nil {
			t.Fatalf("storedUsage err: %v", err)
		}
		return tok, ok
	}

	t.Run("native indicator alone anchors compactedTokens", func(t *testing.T) {
		tok, ok := run(t, []pair{nativeRow(t, "c1")})
		if !ok || tok != 10958 {
			t.Fatalf("got (%v, %v), want (10958, true)", tok, ok)
		}
	})

	t.Run("newer assistant usage after native indicator wins", func(t *testing.T) {
		tok, ok := run(t, []pair{
			nativeRow(t, "c1"),
			assistantRow(t, "u2", `{}`),
			assistantRow(t, "a2", `{"usage":{"inputTokens":17904,"outputTokens":50}}`),
		})
		if !ok || tok != 17954 {
			t.Fatalf("got (%v, %v), want (17954, true)", tok, ok)
		}
	})

	t.Run("in-flight assistant without usage yet keeps compactedTokens", func(t *testing.T) {
		tok, ok := run(t, []pair{
			nativeRow(t, "c1"),
			assistantRow(t, "u2", `{}`),
			assistantRow(t, "a2", `{}`),
		})
		if !ok || tok != 10958 {
			t.Fatalf("got (%v, %v), want (10958, true)", tok, ok)
		}
	})

	t.Run("pre-indicator assistant usage does not override native indicator", func(t *testing.T) {
		tok, ok := run(t, []pair{
			assistantRow(t, "a0", `{"usage":{"inputTokens":19000,"outputTokens":100}}`),
			nativeRow(t, "c1"),
		})
		if !ok || tok != 10958 {
			t.Fatalf("got (%v, %v), want (10958, true)", tok, ok)
		}
	})
}
