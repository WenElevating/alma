package mobilerelay

import (
	"net"
	"testing"
)

// TestLabListenerOnlyBindsLoopback protects development profiles from LAN exposure.
func TestLabListenerOnlyBindsLoopback(t *testing.T) {
	t.Setenv("ALMA_LAB_LOOPBACK", "1")
	listener, err := lanListen(0)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if !listener.Addr().(*net.TCPAddr).IP.IsLoopback() {
		t.Fatal("lab opened to public interfaces")
	}
}
