//go:build linux && amd64

package main

import "syscall"

// 標準 syscall 套件在 amd64 未提供 SYS_RENAMEAT2
const (
	sysRenameat2 = 316
	sysFstatat   = syscall.SYS_NEWFSTATAT
)
