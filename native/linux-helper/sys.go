//go:build linux

package main

import (
	"syscall"
	"unsafe"
)

const (
	atSymlinkNoFollow = 0x100
	atRemoveDir       = 0x200
	renameNoReplace   = 0x1
	oPath             = 0x200000 // O_PATH；標準 syscall 在 amd64 未定義，amd64 與 arm64 數值相同
	dirFlags          = syscall.O_RDONLY | syscall.O_DIRECTORY | syscall.O_NOFOLLOW | syscall.O_CLOEXEC
)

func errnoOf(e syscall.Errno) error {
	if e == 0 {
		return nil
	}
	return e
}

// 不跟隨符號連結的 fstatat
func fstatat(dir int, name string, st *syscall.Stat_t) error {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, e := syscall.Syscall6(sysFstatat, uintptr(dir), uintptr(unsafe.Pointer(p)), uintptr(unsafe.Pointer(st)), atSymlinkNoFollow, 0, 0)
	return errnoOf(e)
}

func renameat2(oldDir int, oldName string, newDir int, newName string, flags uint) error {
	p0, err := syscall.BytePtrFromString(oldName)
	if err != nil {
		return err
	}
	p1, err := syscall.BytePtrFromString(newName)
	if err != nil {
		return err
	}
	_, _, e := syscall.Syscall6(sysRenameat2, uintptr(oldDir), uintptr(unsafe.Pointer(p0)), uintptr(newDir), uintptr(unsafe.Pointer(p1)), uintptr(flags), 0)
	return errnoOf(e)
}

// flags 為 0：不跟隨符號連結
func linkat(oldDir int, oldName string, newDir int, newName string) error {
	p0, err := syscall.BytePtrFromString(oldName)
	if err != nil {
		return err
	}
	p1, err := syscall.BytePtrFromString(newName)
	if err != nil {
		return err
	}
	_, _, e := syscall.Syscall6(syscall.SYS_LINKAT, uintptr(oldDir), uintptr(unsafe.Pointer(p0)), uintptr(newDir), uintptr(unsafe.Pointer(p1)), 0, 0)
	return errnoOf(e)
}

func unlinkat(dir int, name string, flags int) error {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, e := syscall.Syscall(syscall.SYS_UNLINKAT, uintptr(dir), uintptr(unsafe.Pointer(p)), uintptr(flags))
	return errnoOf(e)
}

// 只查詢屬性是否存在（大小 0）
func fgetxattr(fd int, name string) error {
	p, err := syscall.BytePtrFromString(name)
	if err != nil {
		return err
	}
	_, _, e := syscall.Syscall6(syscall.SYS_FGETXATTR, uintptr(fd), uintptr(unsafe.Pointer(p)), 0, 0, 0, 0)
	return errnoOf(e)
}

func writeAll(fd int, data []byte) error {
	for len(data) > 0 {
		n, err := syscall.Write(fd, data)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		if n <= 0 {
			return syscall.EIO
		}
		data = data[n:]
	}
	return nil
}

func isDir(st *syscall.Stat_t) bool  { return st.Mode&syscall.S_IFMT == syscall.S_IFDIR }
func isReg(st *syscall.Stat_t) bool  { return st.Mode&syscall.S_IFMT == syscall.S_IFREG }
func isLink(st *syscall.Stat_t) bool { return st.Mode&syscall.S_IFMT == syscall.S_IFLNK }
