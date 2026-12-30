//go:build !windows

package diagreport

// workingSet is 0: the resident set is read on Windows, where the desktop
// app runs; elsewhere the perf test reports the Go runtime's own numbers.
func workingSet() uint64 { return 0 }
