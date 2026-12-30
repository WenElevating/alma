// Package completionqueue holds the SQLite contract shared with the Node
// sender. A single UPDATE RETURNING claims each delivery, even when both
// processes are awake. SQL never contains phone tokens or reply text.
package completionqueue

import (
	_ "embed"
	"encoding/json"
	"strings"
)

//go:embed queries.json
var queries []byte

var SQL = func() map[string]string {
	var parts map[string][]string
	if err := json.Unmarshal(queries, &parts); err != nil {
		panic(err)
	}
	result := make(map[string]string, len(parts))
	for name, lines := range parts {
		result[name] = strings.Join(lines, " ")
	}
	return result
}()
