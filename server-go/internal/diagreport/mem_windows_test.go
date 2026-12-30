//go:build windows

package diagreport

import (
	"syscall"
	"unsafe"
)

var processMemoryInfo = syscall.NewLazyDLL("kernel32.dll").NewProc("K32GetProcessMemoryInfo")

// processMemoryCounters is the Win32 PROCESS_MEMORY_COUNTERS.
type processMemoryCounters struct {
	Size                       uint32
	PageFaultCount             uint32
	PeakWorkingSetSize         uintptr
	WorkingSetSize             uintptr
	QuotaPeakPagedPoolUsage    uintptr
	QuotaPagedPoolUsage        uintptr
	QuotaPeakNonPagedPoolUsage uintptr
	QuotaNonPagedPoolUsage     uintptr
	PagefileUsage              uintptr
	PeakPagefileUsage          uintptr
}

// workingSet is this process's resident set in bytes, the number Task
// Manager shows; 0 when Windows does not say.
func workingSet() uint64 {
	var c processMemoryCounters
	c.Size = uint32(unsafe.Sizeof(c))
	process, _ := syscall.GetCurrentProcess()
	ok, _, _ := syscall.SyscallN(processMemoryInfo.Addr(), uintptr(process), uintptr(unsafe.Pointer(&c)), uintptr(c.Size))
	if ok == 0 {
		return 0
	}
	return uint64(c.WorkingSetSize)
}
