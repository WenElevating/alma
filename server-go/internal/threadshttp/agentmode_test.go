package threadshttp

import (
	"github.com/yetone/alma/server-go/internal/jsonx"
	"github.com/yetone/alma/server-go/internal/routetest"
	"testing"
)

func TestNewInteractiveACPDefaultsToNative(t *testing.T) {
	db, reg, _ := setup(t)
	exec(t, db, `CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY,type TEXT,enabled INTEGER)`)
	exec(t, db, `INSERT INTO providers(id,type,enabled) VALUES ('dsh','acp',1),('normal','openai',1)`)
	for _, tc := range []struct {
		body   string
		native bool
	}{
		{`{"title":"D","model":"dsh:agent:model"}`, true},
		{`{"title":"N","model":"normal:example"}`, false},
		{`{"title":"H","model":"dsh:agent:model","headless":true}`, false},
	} {
		row := routetest.Obj(t, reg, "POST", "/api/threads", tc.body, 201)
		meta, _ := jsonx.AsObject(row.Val("metadata"))
		if (meta != nil && meta.Val("agentContextMode") == "native") != tc.native {
			t.Errorf("mode mismatch for %s", tc.body)
		}
	}
}
