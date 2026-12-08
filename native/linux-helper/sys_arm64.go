//go:build linux && arm64

package main

import "syscall"

const (
	sysRenameat2 = syscall.SYS_RENAMEAT2
	sysFstatat   = syscall.SYS_FSTATAT
)
