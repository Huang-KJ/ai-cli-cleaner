//go:build linux

package main

var atomicRename = renameat2

// 分開建立連結與移除來源無法保障並行寫入，核心不支援時直接回報失敗。
func renameExclusive(srcDir int, src string, dstDir int, dst string) error {
	return atomicRename(srcDir, src, dstDir, dst, renameNoReplace)
}
