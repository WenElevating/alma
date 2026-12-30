package app

import "testing"

func TestMobileCompletionPushSetting(t *testing.T) {
	const key = "general.mobileCompletionPushMode"
	sh := newSettingsHarness(t, "general", 3200)
	sh.frames(20)
	if sh.a.sw.str(key) != "whenAway" {
		t.Fatalf("unexpected upgrade default %q", sh.a.sw.str(key))
	}
	sh.click(t, "When away from computer")
	sh.frames(6)
	sh.click(t, "After every reply")
	sh.waitPut(t, 1)
	sh.frames(5)
	sh.mu.Lock()
	general, _ := sh.puts[0]["general"].(map[string]any)
	sh.mu.Unlock()
	if general["mobileCompletionPushMode"] != "always" {
		t.Fatalf("saved general settings = %v", general)
	}
	if sh.a.sw.str(key) != "always" || !sh.a.sw.on("general.chatNotifications") {
		t.Fatal("mobile and desktop settings must be independent")
	}
	r, ok := resetNear(sh, "Phone notifications for completed replies")
	if !ok {
		t.Fatal("missing reset button")
	}
	sh.tt.ClickAt(r.X+r.W/2, r.Y+r.H/2)
	sh.waitPut(t, 2)
	if sh.a.sw.str(key) != "whenAway" {
		t.Fatal("reset did not restore the activity policy")
	}
}
