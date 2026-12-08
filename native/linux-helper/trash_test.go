//go:build linux

package main

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

var infoPattern = regexp.MustCompile(`^\[Trash Info\]\nPath=([^\n]+)\nDeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\n$`)

// 回傳家目錄與工作目錄，並清除 XDG_DATA_HOME
func trashSetup(t *testing.T) (string, string) {
	base := t.TempDir()
	home, work := base+"/home", base+"/work"
	must(t, os.Mkdir(home, 0755))
	must(t, os.Mkdir(work, 0755))
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", "")
	return home, work
}

func infoPath(t *testing.T, file string) string {
	t.Helper()
	m := infoPattern.FindStringSubmatch(readText(t, file))
	if m == nil {
		t.Fatalf("malformed trashinfo: %q", readText(t, file))
	}
	return m[1]
}

func mode(t *testing.T, p string) os.FileMode {
	t.Helper()
	info, err := os.Lstat(p)
	must(t, err)
	return info.Mode().Perm()
}

func TestTrashHome(t *testing.T) {
	home, work := trashSetup(t)
	src := work + "/a b%é.txt"
	must(t, os.WriteFile(src, []byte("data"), 0644))
	must(t, runTrash([]string{src}))
	trash := home + "/.local/share/Trash"
	if exists(src) || readText(t, trash+"/files/a b%é.txt") != "data" {
		t.Fatal("file not moved to home Trash")
	}
	got := infoPath(t, trash+"/info/a b%é.txt.trashinfo")
	want := encodePath(work) + "/a%20b%25%C3%A9.txt"
	if got != want {
		t.Fatalf("Path=%q want %q", got, want)
	}
	for _, p := range []string{home + "/.local", home + "/.local/share", trash, trash + "/files", trash + "/info"} {
		if mode(t, p) != 0700 {
			t.Errorf("%s mode %v", p, mode(t, p))
		}
	}
	if mode(t, trash+"/info/a b%é.txt.trashinfo") != 0600 {
		t.Error("trashinfo must be 0600")
	}
}

func TestTrashEncoding(t *testing.T) {
	if got := encodePath("/a/b c/!~*'()-_.x/%\n:@"); got != "/a/b%20c/!~*'()-_.x/%25%0A%3A%40" {
		t.Fatalf("got %q", got)
	}
}

func TestTrashNameCollision(t *testing.T) {
	home, work := trashSetup(t)
	trash := home + "/.local/share/Trash"
	for i := 0; i < 3; i++ {
		dir := work + "/d" + strconv.Itoa(i)
		must(t, os.Mkdir(dir, 0755))
		must(t, os.WriteFile(dir+"/dup.txt", []byte(strconv.Itoa(i)), 0644))
		must(t, runTrash([]string{dir + "/dup.txt"}))
	}
	for i, name := range []string{"dup.txt", "dup.txt.2", "dup.txt.3"} {
		if readText(t, trash+"/files/"+name) != strconv.Itoa(i) {
			t.Fatalf("%s has wrong content", name)
		}
		if infoPath(t, trash+"/info/"+name+".trashinfo") != work+"/d"+strconv.Itoa(i)+"/dup.txt" {
			t.Fatalf("%s has wrong Path", name)
		}
	}
	// files 內有孤兒項目（無 info）時不覆蓋，改用下一個名稱並移除剛建的 info
	must(t, os.WriteFile(trash+"/files/orphan", []byte("orphan"), 0644))
	must(t, os.WriteFile(work+"/orphan", []byte("new"), 0644))
	must(t, runTrash([]string{work + "/orphan"}))
	if readText(t, trash+"/files/orphan") != "orphan" || readText(t, trash+"/files/orphan.2") != "new" || exists(trash+"/info/orphan.trashinfo") {
		t.Fatal("orphan collision handled incorrectly")
	}
}

func TestTrashSymlinkAndDirectory(t *testing.T) {
	home, work := trashSetup(t)
	trash := home + "/.local/share/Trash"
	must(t, os.WriteFile(work+"/target", []byte("t"), 0644))
	must(t, os.Symlink(work+"/target", work+"/link"))
	must(t, os.MkdirAll(work+"/tree/sub", 0755))
	must(t, os.WriteFile(work+"/tree/sub/f", []byte("f"), 0644))
	must(t, runTrash([]string{work + "/link", work + "/tree"}))
	var st syscall.Stat_t
	must(t, syscall.Lstat(trash+"/files/link", &st))
	if !isLink(&st) || readText(t, work+"/target") != "t" || exists(work+"/link") {
		t.Fatal("symlink not moved as a link")
	}
	if readText(t, trash+"/files/tree/sub/f") != "f" || exists(work+"/tree") {
		t.Fatal("directory not moved")
	}
	// 祖先為符號連結時仍可使用
	must(t, os.Symlink(work, work+"/alias"))
	must(t, os.WriteFile(work+"/via", []byte("v"), 0644))
	must(t, runTrash([]string{work + "/alias/via"}))
	if exists(work+"/via") || infoPath(t, trash+"/info/via.trashinfo") != work+"/alias/via" {
		t.Fatal("symlinked ancestor not handled")
	}
}

func TestTrashRejects(t *testing.T) {
	home, work := trashSetup(t)
	must(t, os.WriteFile(work+"/keep", []byte("k"), 0644))
	for _, bad := range []string{"relative", "/", work + "/../work/keep", work + "/./keep", work + "//keep", work + "/keep/"} {
		if err := runTrash([]string{work + "/keep", bad}); err == nil || !strings.HasPrefix(err.Error(), "Trash paths must be normalized") {
			t.Fatalf("%q accepted: %v", bad, err)
		}
		if !exists(work + "/keep") {
			t.Fatal("batch partially applied")
		}
	}
	if exists(home + "/.local") {
		t.Fatal("Trash created before validation")
	}
	if err := runTrash([]string{work + "/missing"}); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("missing source: %v", err)
	}
	for _, p := range []string{home + "/.local/share/Trash", home + "/.local/share/Trash/files", home + "/.local", home} {
		if err := runTrash([]string{p}); err == nil || !strings.HasPrefix(err.Error(), "Refusing") {
			t.Fatalf("%s: %v", p, err)
		}
	}
	// 中途失敗時停止，先前項目保持已移動
	must(t, os.WriteFile(work+"/first", []byte("1"), 0644))
	must(t, os.WriteFile(work+"/third", []byte("3"), 0644))
	if err := runTrash([]string{work + "/first", work + "/missing", work + "/third"}); err == nil {
		t.Fatal("expected failure")
	}
	if exists(work+"/first") || !exists(work+"/third") {
		t.Fatal("unexpected batch behaviour")
	}
	t.Setenv("XDG_DATA_HOME", "")
	t.Setenv("HOME", "relative")
	if err := runTrash([]string{work + "/third"}); err == nil || err.Error() != "HOME must be an absolute path." {
		t.Fatalf("relative HOME: %v", err)
	}
}

func TestTrashXDGDataHome(t *testing.T) {
	_, work := trashSetup(t)
	xdg := work + "/xdg"
	t.Setenv("XDG_DATA_HOME", xdg)
	must(t, os.WriteFile(work+"/x", []byte("x"), 0644))
	must(t, runTrash([]string{work + "/x"}))
	if readText(t, xdg+"/Trash/files/x") != "x" {
		t.Fatal("XDG_DATA_HOME ignored")
	}
	// 家目錄垃圾桶不得是符號連結
	t.Setenv("XDG_DATA_HOME", work+"/xdg2")
	must(t, os.Mkdir(work+"/xdg2", 0700))
	must(t, os.Symlink(xdg+"/Trash", work+"/xdg2/Trash"))
	must(t, os.WriteFile(work+"/y", []byte("y"), 0644))
	if err := runTrash([]string{work + "/y"}); err == nil || !exists(work+"/y") {
		t.Fatal("symlinked Trash accepted")
	}
}

func TestTrashTopdir(t *testing.T) {
	_, work := trashSetup(t)
	const top = "/dev/shm"
	var shm, wst syscall.Stat_t
	if syscall.Stat(top, &shm) != nil || syscall.Stat(work, &wst) != nil || shm.Dev == wst.Dev || syscall.Access(top, 2) != nil {
		t.Skip("/dev/shm is not a separate writable filesystem")
	}
	uid := strconv.Itoa(os.Getuid())
	shared, private := top+"/.Trash", top+"/.Trash-"+uid
	if exists(shared) || exists(private) {
		t.Skip("existing /dev/shm Trash directories")
	}
	dir, err := os.MkdirTemp(top, "lh-test-")
	must(t, err)
	t.Cleanup(func() {
		os.Chmod(dir+"/locked", 0755)
		os.RemoveAll(dir)
		os.RemoveAll(shared)
		os.RemoveAll(private)
	})
	rel := strings.TrimPrefix(dir, top+"/")
	write := func(name string) string {
		must(t, os.WriteFile(dir+"/"+name, []byte(name), 0644))
		return dir + "/" + name
	}
	// .Trash-$uid 可被他人寫入：拒絕使用且不移動
	must(t, os.Mkdir(private, 0700))
	must(t, os.Chmod(private, 0777))
	if err := runTrash([]string{write("f0")}); err == nil || err.Error() != "No usable Trash directory on the source filesystem: Trash directory must not be writable by group or others." {
		t.Fatalf("writable .Trash-$uid accepted: %v", err)
	}
	if !exists(dir + "/f0") {
		t.Fatal("source moved into writable Trash")
	}
	must(t, os.Chmod(private, 0700))
	// 沒有 .Trash：用 .Trash-$uid
	must(t, runTrash([]string{write("f 1")}))
	if readText(t, private+"/files/f 1") != "f 1" || infoPath(t, private+"/info/f 1.trashinfo") != rel+"/f%201" || mode(t, private) != 0700 {
		t.Fatal(".Trash-$uid not used correctly")
	}
	// .Trash 沒有 sticky：不得使用
	must(t, os.Mkdir(shared, 0777))
	must(t, os.Chmod(shared, 0777))
	must(t, runTrash([]string{write("f2")}))
	if readText(t, private+"/files/f2") != "f2" || exists(shared+"/"+uid) {
		t.Fatal("non-sticky .Trash was used")
	}
	// .Trash 有 sticky 但 .Trash/$uid 可被他人寫入：改用 .Trash-$uid
	must(t, os.Chmod(shared, 0777|os.ModeSticky))
	must(t, os.Mkdir(shared+"/"+uid, 0700))
	must(t, os.Chmod(shared+"/"+uid, 0777))
	must(t, runTrash([]string{write("f4")}))
	if readText(t, private+"/files/f4") != "f4" || exists(shared+"/"+uid+"/files") {
		t.Fatal("writable .Trash/$uid was used")
	}
	must(t, os.Chmod(shared+"/"+uid, 0700))
	// .Trash 有 sticky：用 .Trash/$uid
	must(t, runTrash([]string{write("f3")}))
	if readText(t, shared+"/"+uid+"/files/f3") != "f3" || infoPath(t, shared+"/"+uid+"/info/f3.trashinfo") != rel+"/f3" || mode(t, shared+"/"+uid) != 0700 {
		t.Fatal(".Trash/$uid not used correctly")
	}
	// 祖先目錄只有執行權限（擁有者亦不可讀）時仍能找到 topdir
	must(t, os.MkdirAll(dir+"/locked/sub", 0755))
	must(t, os.WriteFile(dir+"/locked/sub/f5", []byte("f5"), 0644))
	must(t, os.Chmod(dir+"/locked", 0111))
	must(t, runTrash([]string{dir + "/locked/sub/f5"}))
	if readText(t, shared+"/"+uid+"/files/f5") != "f5" || infoPath(t, shared+"/"+uid+"/info/f5.trashinfo") != rel+"/locked/sub/f5" {
		t.Fatal("execute-only ancestor not handled")
	}
	// 拒絕丟棄 topdir 垃圾桶本身
	if err := runTrash([]string{shared + "/" + uid}); err == nil || !strings.HasPrefix(err.Error(), "Refusing") {
		t.Fatalf("topdir Trash accepted: %v", err)
	}
}

func TestTrashExecuteOnlyAncestor(t *testing.T) {
	base := t.TempDir()
	locked := base + "/locked"
	home, work := locked+"/home", locked+"/work"
	must(t, os.MkdirAll(home, 0755))
	must(t, os.MkdirAll(work, 0755))
	must(t, os.WriteFile(work+"/f", []byte("f"), 0644))
	// 擁有者亦只有執行權限，模擬 0711 祖先對其他使用者的情況
	must(t, os.Chmod(locked, 0111))
	t.Cleanup(func() { os.Chmod(locked, 0755) })
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", "")
	must(t, runTrash([]string{work + "/f"}))
	if readText(t, home+"/.local/share/Trash/files/f") != "f" || exists(work+"/f") {
		t.Fatal("trash under execute-only ancestor failed")
	}
	// 來源的父目錄需可讀（用於 fsync），不可讀時失敗且不移動
	if err := runTrash([]string{home}); err == nil || !exists(home) {
		t.Fatalf("home accepted: %v", err)
	}
}

func TestTrashWritableHomeTrash(t *testing.T) {
	home, work := trashSetup(t)
	trash := home + "/.local/share/Trash"
	must(t, os.MkdirAll(trash+"/files", 0700))
	must(t, os.Chmod(trash+"/files", 0770))
	must(t, os.WriteFile(work+"/f", []byte("f"), 0644))
	if err := runTrash([]string{work + "/f"}); err == nil || err.Error() != "Home Trash directory must not be writable by group or others." {
		t.Fatalf("writable files accepted: %v", err)
	}
	must(t, os.Chmod(trash+"/files", 0700))
	must(t, os.Chmod(trash, 0757))
	if err := runTrash([]string{work + "/f"}); err == nil || err.Error() != "Home Trash directory must not be writable by group or others." {
		t.Fatalf("writable Trash accepted: %v", err)
	}
	if !exists(work+"/f") || exists(trash+"/info/f.trashinfo") {
		t.Fatal("source moved into writable Trash")
	}
	must(t, os.Chmod(trash, 0700))
	must(t, runTrash([]string{work + "/f"}))
	if readText(t, trash+"/files/f") != "f" {
		t.Fatal("trash failed after fixing modes")
	}
}
