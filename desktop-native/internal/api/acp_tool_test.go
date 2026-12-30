package api

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestPartLegacyACPToolError(t *testing.T) {
	const missing = "AI_NoSuchToolError: Model tried to call unavailable tool 'acp.acp_provider_agent_dynamic_tool'. No tools are available."
	for _, tc := range []struct {
		state, output, text string
		hide                bool
	}{
		{"output-available", `{"exitCode":0}`, missing, true},
		{"output-available", `""`, missing, true},
		{"output-error", `"failed"`, missing, false},
		{"permission-denied", `""`, missing, false},
		{"output-available", `null`, missing, false},
		{"output-available", `"partial"`, "permission denied", false},
		{"output-available", `"done"`, strings.Replace(missing, "acp.acp_provider_agent_dynamic_tool", "Read", 1), false},
	} {
		raw := `{"type":"tool-Bash","state":"` + tc.state + `","output":` + tc.output + `,"errorText":"` + tc.text + `"}`
		var p Part
		if err := json.Unmarshal([]byte(raw), &p); err != nil {
			t.Fatal(err)
		}
		if (p.ErrorText == "") != tc.hide || !strings.Contains(string(p.Raw), tc.text) {
			t.Errorf("state=%s output=%s error=%q raw=%s", tc.state, tc.output, p.ErrorText, p.Raw)
		}
	}
}
