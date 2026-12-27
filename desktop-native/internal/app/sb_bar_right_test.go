package app

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// TestSbBarAtRight: the sidebar list's scroll bar runs down its right edge
// again, in the strip the rows leave there, and its thumb is capped at
// sbThumbMax of the track: a list barely longer than its view no longer
// shows a bar nearly as tall as itself.
func TestSbBarAtRight(t *testing.T) {
	var sc ui.ScrollState
	clicked := -1
	view := func(c *ui.Context) {
		ui.Scroll(c.Key("sb-right")).TrackScroll(&sc).ScrollbarThumbMax(sbThumbMax).Width(300).Height(300).Background(ui.RGB(255, 255, 255)).Children(func() {
			for i := 0; i < 9; i++ {
				if ui.Box(c.Key(i)).Width(300).Height(40).Clicked() {
					clicked = i
				}
			}
		})
	}
	tt := ui.NewTester(view, 300, 300)
	tt.Frame()
	tt.Move(150, 150) // the bars show while the pointer is over the scroller
	tt.Frame()
	tt.Frame()
	tt.ClickAt(4, 150)
	tt.Frame()
	if sc.Y != 0 || clicked != 3 {
		t.Fatalf("a press at the left edge: offset %v, row %d; want row 3 and no scroll", sc.Y, clicked)
	}
	clicked = -1
	// Content 360 in a 300 view: an uncapped thumb would run from y 2 to
	// y 249, so a press at y 150 would take the thumb and not scroll; capped
	// at a third it ends at y 101, and the press lands on the track.
	tt.Move(296, 150)
	tt.Frame()
	tt.Frame()
	tt.ClickAt(296, 150)
	tt.Frame()
	if sc.Y <= 0 || clicked != -1 {
		t.Fatalf("a press on the right track at y 150: offset %v, row %d; want a scroll there and no row", sc.Y, clicked)
	}
}
