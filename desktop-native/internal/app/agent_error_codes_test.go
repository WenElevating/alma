package app

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/yetone/alma/desktop-native/internal/i18n"
)

// contractAgentErrorCodes reads the codes out of shared/lib/agentLifecycle.ts,
// the contract every client shares, so this table cannot fall behind it.
func contractAgentErrorCodes(t *testing.T) []string {
	t.Helper()
	src, err := os.ReadFile(filepath.Join("..", "..", "..", "shared", "lib", "agentLifecycle.ts"))
	if err != nil {
		t.Fatalf("read the contract: %v", err)
	}
	block := regexp.MustCompile(`AGENT_ERROR_CODES = \[([\s\S]*?)\] as const`).FindSubmatch(src)
	if block == nil {
		t.Fatal("AGENT_ERROR_CODES not found in shared/lib/agentLifecycle.ts")
	}
	var codes []string
	for _, m := range regexp.MustCompile(`'([A-Z]+(?:_[A-Z]+)+)'`).FindAllStringSubmatch(string(block[1]), -1) {
		codes = append(codes, m[1])
	}
	if len(codes) == 0 {
		t.Fatal("no codes read from the contract")
	}
	return codes
}

func TestAgentErrorCodesCoverTheContract(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	contract := map[string]bool{}
	for _, code := range contractAgentErrorCodes(t) {
		contract[code] = true
		if _, ok := agentErrorCodes[code]; !ok {
			t.Errorf("the contract names %s and the error card has no row for it", code)
		}
	}
	for code := range agentErrorCodes {
		if !contract[code] {
			t.Errorf("the error card words %s, which the contract does not name", code)
		}
	}
	// Every row words both its lines in the locale, and none but the two with a
	// fix in Settings hides Retry.
	for code, row := range agentErrorCodes {
		if agentErrorTitle(code) == "" {
			t.Errorf("%s has no title in the locale", code)
		}
		if agentErrorHint(code, 1) == "" {
			t.Errorf("%s has no hint in the locale", code)
		}
		if _, ok := agentErrorUIOf(code); !ok {
			t.Errorf("%s does not look itself up", code)
		}
		if row.settings && row.neverRetry {
			t.Errorf("%s both opens Settings and offers nothing", code)
		}
	}
	if agentErrorTitle("not-a-code") != "" || agentErrorHint("", 3) != "" {
		t.Error("an unknown code must word nothing, so the card keeps the plain error")
	}
}

func TestAgentErrorHintCountsTheTries(t *testing.T) {
	i18n.SetLanguage("en")
	t.Cleanup(func() { i18n.SetLanguage("en") })
	once := agentErrorHint("AGENT_START_FAILED", 1)
	if once == "" || strings.HasPrefix(once, "Tried") {
		t.Fatalf("one try is not worth counting: %q", once)
	}
	thrice := agentErrorHint("AGENT_START_FAILED", 3)
	if !strings.HasPrefix(thrice, "Tried 3 times. ") || !strings.HasSuffix(thrice, once) {
		t.Fatalf("three tries = %q, want the count before %q", thrice, once)
	}
}

func TestAgentErrorCodesAreWordedInEveryLanguage(t *testing.T) {
	for _, lang := range []string{"en", "zh-CN", "ja", "ru"} {
		i18n.SetLanguage(lang)
		for code, row := range agentErrorCodes {
			// A missing key would come back as the fallback (the English text in the table).
			if got := i18n.T(row.titleKey, "\x00"); got == "\x00" {
				t.Errorf("%s: %s has no title", lang, code)
			}
			if got := i18n.T(row.hintKey, "\x00"); got == "\x00" {
				t.Errorf("%s: %s has no hint", lang, code)
			}
		}
	}
	i18n.SetLanguage("en")
}
