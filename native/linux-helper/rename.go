//go:build linux

package main

import "syscall"

// 不覆蓋既有物件的 rename；目的地已存在時回傳 syscall.EEXIST。
func renameExclusive(srcDir int, src string, dstDir int, dst string) error {
	err := renameat2(srcDir, src, dstDir, dst, renameNoReplace)
	if err != syscall.EINVAL && err != syscall.ENOSYS && err != syscall.EOPNOTSUPP {
		return err
	}
	// 檔案系統不支援 RENAME_NOREPLACE（如 NFS、部分 FUSE）時改走仍不覆蓋的退路
	var st syscall.Stat_t
	if err := fstatat(srcDir, src, &st); err != nil {
		return err
	}
	if isDir(&st) {
		return renameDirFallback(srcDir, src, dstDir, dst)
	}
	return renameLinkFallback(srcDir, src, dstDir, dst)
}

// 非目錄：硬連結建立目的地（EEXIST 即失敗），再移除來源
func renameLinkFallback(srcDir int, src string, dstDir int, dst string) error {
	if err := linkat(srcDir, src, dstDir, dst); err != nil {
		return err
	}
	if err := unlinkat(srcDir, src, 0); err != nil {
		removeIfSame(srcDir, src, dstDir, dst)
		return err
	}
	return nil
}

// 只有目的地仍與來源是同一物件（同 dev/ino）時才移除目的地連結；已被取代則保留
func removeIfSame(srcDir int, src string, dstDir int, dst string) {
	var sst, dst2 syscall.Stat_t
	if fstatat(srcDir, src, &sst) != nil || fstatat(dstDir, dst, &dst2) != nil {
		return
	}
	if sst.Dev == dst2.Dev && sst.Ino == dst2.Ino {
		unlinkat(dstDir, dst, 0)
	}
}

// 目錄：先建空目錄佔位（EEXIST 即失敗），再以 rename 取代該空目錄
func renameDirFallback(srcDir int, src string, dstDir int, dst string) error {
	if err := syscall.Mkdirat(dstDir, dst, 0700); err != nil {
		return err
	}
	// 退路可能源自 renameat2 回 ENOSYS（如 seccomp），故改用一般 renameat
	if err := syscall.Renameat(srcDir, src, dstDir, dst); err != nil {
		unlinkat(dstDir, dst, atRemoveDir)
		return err
	}
	return nil
}
