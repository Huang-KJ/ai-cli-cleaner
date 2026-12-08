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
func TestRenameLinkFallback(t *testing.T)  { checkFileRename(t, renameLinkFallback) }
func TestRenameDirFallback(t *testing.T)   { checkDirRename(t, renameDirFallback) }

func TestRenameDirFallbackCleansPlaceholder(t *testing.T) {
	dir := t.TempDir()
	fd := openTestDir(t, dir)
	// 來源不存在：佔位目錄建立後 rename 失敗，須清除佔位
	if err := renameDirFallback(fd, "missing", fd, "dst"); err != syscall.ENOENT {
		t.Fatalf("expected ENOENT, got %v", err)
	}
	if exists(dir + "/dst") {
		t.Fatal("placeholder directory was left behind")
	}
}

func TestRenameLinkFallbackUnlinkFailure(t *testing.T) {
	base := t.TempDir()
	srcDir, dstDir := base+"/src", base+"/dst"
	must(t, os.Mkdir(srcDir, 0755))
	must(t, os.Mkdir(dstDir, 0755))
	must(t, os.WriteFile(srcDir+"/f", []byte("f"), 0644))
	// 來源目錄不可寫：linkat 成功、unlinkat 失敗
	must(t, os.Chmod(srcDir, 0555))
	t.Cleanup(func() { os.Chmod(srcDir, 0755) })
	sfd, dfd := openTestDir(t, srcDir), openTestDir(t, dstDir)
	if err := renameLinkFallback(sfd, "f", dfd, "g"); err != syscall.EACCES {
		t.Fatalf("expected EACCES, got %v", err)
	}
	if readText(t, srcDir+"/f") != "f" || exists(dstDir+"/g") {
		t.Fatal("same-object destination link was not removed")
	}
}

func TestRemoveIfSameKeepsReplacement(t *testing.T) {
	dir := t.TempDir()
	fd := openTestDir(t, dir)
	must(t, os.WriteFile(dir+"/src", []byte("src"), 0644))
	must(t, os.WriteFile(dir+"/other", []byte("other"), 0644))
	removeIfSame(fd, "src", fd, "other")
	if readText(t, dir+"/other") != "other" {
		t.Fatal("replaced destination was removed")
	}
	must(t, os.Link(dir+"/src", dir+"/same"))
	removeIfSame(fd, "src", fd, "same")
	if exists(dir+"/same") || readText(t, dir+"/src") != "src" {
		t.Fatal("same-object destination not removed")
	}
	// 來源已不存在時保留目的地
	must(t, os.Link(dir+"/src", dir+"/only"))
	must(t, os.Remove(dir+"/src"))
	removeIfSame(fd, "src", fd, "only")
	if readText(t, dir+"/only") != "src" {
		t.Fatal("sole remaining link was removed")
	}
}

// 以 seccomp 讓 renameat2 回 ENOSYS 時執行；否則略過
func TestRenameWithoutRenameat2(t *testing.T) {
	fd := openTestDir(t, t.TempDir())
	if err := renameat2(fd, "probe-a", fd, "probe-b", renameNoReplace); err != syscall.ENOSYS {
		t.Skipf("renameat2 available (%v)", err)
	}
	checkFileRename(t, renameExclusive)
	checkDirRename(t, renameExclusive)
}
