//go:build !windows

package mobilehost

import "os/exec"

func hideConsole(*exec.Cmd) {}

func contain(int) uintptr { return 0 }

func terminateJob(uintptr) {}

func closeJob(uintptr) {}
