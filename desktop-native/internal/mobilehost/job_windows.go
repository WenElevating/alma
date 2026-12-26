//go:build windows

package mobilehost

import (
	"log"
	"os/exec"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// hideConsole starts the host without a console window (Alma is a GUI app).
func hideConsole(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= windows.CREATE_NO_WINDOW
	cmd.SysProcAttr.HideWindow = true
}

// contain puts the host in a job object that kills it when Alma's last handle
// closes (quit, crash, Task Manager). Children it starts break away so a
// browser it opens is not killed with it.
func contain(pid int) uintptr {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		log.Printf("mobile host job: %v", err)
		return 0
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		log.Printf("mobile host job limits: %v", err)
		windows.CloseHandle(job)
		return 0
	}
	p, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		windows.CloseHandle(job)
		return 0
	}
	defer windows.CloseHandle(p)
	if err := windows.AssignProcessToJobObject(job, p); err != nil {
		log.Printf("mobile host job: %v", err)
		windows.CloseHandle(job)
		return 0
	}
	return uintptr(job)
}

func terminateJob(job uintptr) { _ = windows.TerminateJobObject(windows.Handle(job), 0) }

func closeJob(job uintptr) {
	if job != 0 {
		windows.CloseHandle(windows.Handle(job))
	}
}
