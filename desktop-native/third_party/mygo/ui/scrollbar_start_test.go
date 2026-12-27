package ui

import (
	"math"
	"testing"
)

// A start bar hugs its edge, 1 from it, so a list that leaves a strip of
// 6.5 there (the sidebar's sbBarGutter) keeps its rows clear of it
// (Discord: zevin_zh). An end bar and a right-to-left one keep their 3,
// unless the end bar hugs its edge too (ScrollbarHugEdge), on the track
// it would otherwise run.
func TestScrollBarsStartHugsTheEdge(t *testing.T) {
	box := Rect{10, 0, 200, 300}
	g := scrollBars(box, [4]float32{}, 200, 900, 0, 0, flagScrollY, 4, false, true, 0, 0, false)
	if !g.vertical || g.v.X != 11 || g.v.X+g.v.W > box.X+6.5 {
		t.Fatalf("start bar at %v..%v, want 11 and clear of a 6.5 strip", g.v.X, g.v.X+g.v.W)
	}
	if g.vTrack.X != box.X {
		t.Fatalf("start track at %v, want the edge %v", g.vTrack.X, box.X)
	}
	if g := scrollBars(box, [4]float32{}, 200, 900, 0, 0, flagScrollY, 4, true, false, 0, 0, false); g.v.X != 13 {
		t.Fatalf("right-to-left bar at %v, want 13", g.v.X)
	}
	if g := scrollBars(box, [4]float32{}, 200, 900, 0, 0, flagScrollY, 4, false, false, 0, 0, false); g.v.X != box.X+box.W-4-3 {
		t.Fatalf("end bar at %v", g.v.X)
	}
	hug := scrollBars(box, [4]float32{}, 200, 900, 0, 0, flagScrollY, 4, false, false, 0, 0, true)
	if hug.v.X != box.X+box.W-4-1 || hug.vTrack.X != box.X+box.W-4-6 {
		t.Fatalf("end bar hugging its edge at %v on a track at %v, want %v and %v", hug.v.X, hug.vTrack.X, box.X+box.W-4-1, box.X+box.W-4-6)
	}
}

// A capped thumb is no longer than its share of the track and still runs
// from end to end of it; a proportional thumb already shorter, or no cap,
// is left as it is, and the thumb keeps its minimum length.
func TestScrollBarsThumbMax(t *testing.T) {
	box := Rect{0, 0, 200, 300}
	inner := box.H - 4
	third := float32(1.0 / 3.0)
	near := func(got, want float32) bool { return math.Abs(float64(got-want)) < 1e-3 }
	// Content a fifth longer than the view: a proportional thumb is 5/6 of the track.
	if g := scrollBars(box, [4]float32{}, 200, 360, 0, 0, flagScrollY, 4, false, false, 0, 0, false); !near(g.v.H, inner*300/360) {
		t.Fatalf("proportional thumb %v, want %v", g.v.H, inner*300/360)
	}
	capped := scrollBars(box, [4]float32{}, 200, 360, 0, 0, flagScrollY, 4, false, false, 0, third, false)
	if !near(capped.v.H, inner*third) {
		t.Fatalf("capped thumb %v, want a third of the track, %v", capped.v.H, inner*third)
	}
	if end := scrollBars(box, [4]float32{}, 200, 360, 0, 60, flagScrollY, 4, false, false, 0, third, false); !near(end.v.Y+end.v.H, box.H-2) {
		t.Fatalf("capped thumb scrolled to the end stops at %v, want %v", end.v.Y+end.v.H, box.H-2)
	}
	if g := scrollBars(box, [4]float32{}, 200, 3600, 0, 0, flagScrollY, 4, false, false, 0, third, false); !near(g.v.H, inner*300/3600) {
		t.Fatalf("thumb %v under a cap it doesn't reach, want %v", g.v.H, inner*300/3600)
	}
	if g := scrollBars(Rect{0, 0, 200, 60}, [4]float32{}, 200, 61, 0, 0, flagScrollY, 4, false, false, 0, 0.01, false); !near(g.v.H, 24) {
		t.Fatalf("thumb %v with a tiny cap, want the minimum 24", g.v.H)
	}
}
