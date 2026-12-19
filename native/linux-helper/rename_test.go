//go:build linux

package main

import (
	"os"
	"syscall"
	"testing"
)

func openTestDir(t *testing.T, p string) int {
	t.Helper()
	fd, err := syscall.Open(p, dirFlags, 0)
	must(t, err)
	t.Cleanup(func() { syscall.Close(fd) })
	return fd
}

type renameFunc func(int, string, int, string) error

func checkFileRename(t *testing.T, move renameFunc) {
	dir := t.TempDir()
	fd := openTestDir(t, dir)
	must(t, os.WriteFile(dir+"/src", []byte("src"), 0644))
	must(t, os.WriteFile(dir+"/dst", []byte("dst"), 0644))
	if err := move(fd, "src", fd, "dst"); err != syscall.EEXIST {
		t.Fatalf("expected EEXIST, got %v", err)
	}
	if readText(t, dir+"/src") != "src" || readText(t, dir+"/dst") != "dst" {
		t.Fatal("existing destination was overwritten")
	}
	must(t, move(fd, "src", fd, "moved"))
	if exists(dir+"/src") || readText(t, dir+"/moved") != "src" {
		t.Fatal("file was not moved")
	}
	// 符號連結本身被移動，不跟隨
	must(t, os.Symlink(dir+"/moved", dir+"/link"))
	must(t, move(fd, "link", fd, "link2"))
	var st syscall.Stat_t
	must(t, syscall.Lstat(dir+"/link2", &st))
	if !isLink(&st) || exists(dir+"/link") || readText(t, dir+"/moved") != "src" {
		t.Fatal("symlink was not moved as a link")
	}
}

func checkDirRename(t *testing.T, move renameFunc) {
	dir := t.TempDir()
	fd := openTestDir(t, dir)
	must(t, os.MkdirAll(dir+"/src/child", 0755))
	must(t, os.WriteFile(dir+"/src/child/f", []byte("f"), 0644))
	must(t, os.Mkdir(dir+"/emptydst", 0755))
	must(t, os.WriteFile(dir+"/filedst", []byte("dst"), 0644))
	for _, dst := range []string{"emptydst", "filedst"} {
		if err := move(fd, "src", fd, dst); err != syscall.EEXIST {
			t.Fatalf("%s: expected EEXIST, got %v", dst, err)
		}
	}
	if readText(t, dir+"/src/child/f") != "f" || readText(t, dir+"/filedst") != "dst" || !exists(dir+"/emptydst") {
		t.Fatal("existing destination was modified")
	}
	must(t, move(fd, "src", fd, "moved"))
	if exists(dir+"/src") || readText(t, dir+"/moved/child/f") != "f" {
		t.Fatal("directory was not moved")
	}
}

func TestRenameExclusiveFile(t *testing.T) { checkFileRename(t, renameExclusive) }
func TestRenameExclusiveDir(t *testing.T)  { checkDirRename(t, renameExclusive) }

func TestRenameRequiresAtomicMove(t *testing.T) {
	original := atomicRename
	t.Cleanup(func() { atomicRename = original })
	dir := t.TempDir()
	fd := openTestDir(t, dir)
	must(t, os.WriteFile(dir+"/src", []byte("original"), 0600))
	must(t, os.Mkdir(dir+"/folder", 0700))
	for _, cause := range []syscall.Errno{syscall.EINVAL, syscall.ENOSYS, syscall.EOPNOTSUPP} {
		atomicRename = func(from int, src string, to int, dst string, flags uint) error {
			if flags != renameNoReplace {
				t.Fatalf("expected RENAME_NOREPLACE, got %d", flags)
			}
			return cause
		}
		for _, src := range []string{"src", "folder"} {
			if err := renameExclusive(fd, src, fd, "dst"); err != cause {
				t.Fatalf("%s: expected %v, got %v", src, cause, err)
			}
			if exists(dir+"/dst") || !exists(dir+"/folder") || readText(t, dir+"/src") != "original" {
				t.Fatal("unsupported rename changed source or destination")
			}
		}
	}
}
