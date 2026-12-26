package health

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestInstanceIdentitySurvivesHealthReads(t *testing.T) {
	service := Service{DataDir: t.TempDir(), auto: "desktop"}
	var first string
	for i := 0; i < 2; i++ {
		recorder := httptest.NewRecorder()
		if err := service.Get(recorder, httptest.NewRequest("GET", "/api/health", nil), nil, false); err != nil {
			t.Fatal(err)
		}
		var body struct {
			InstanceID string
			DeviceID   string
		}
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.InstanceID == "" || body.InstanceID == body.DeviceID || (i > 0 && body.InstanceID != first) {
			t.Fatalf("invalid health identities: %+v", body)
		}
		first = body.InstanceID
	}
}
