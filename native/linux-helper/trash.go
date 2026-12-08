//go:build linux

package main

// FreeDesktop.org Trash specification 1.0；絕不跨檔案系統複製後刪除。

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const maxNames = 10000

type fileID [2]uint64

type trashDir struct {
	files, info int
	dev         uint64
	topdir      string // 空字串代表家目錄垃圾桶
	guarded     map[fileID]bool
}

func (t *trashDir) close() {
	syscall.Close(t.files)
	syscall.Close(t.info)
}

func idOf(st *syscall.Stat_t) fileID { return fileID{uint64(st.Dev), uint64(st.Ino)} }

func validTrashPath(p string) bool {
	return strings.HasPrefix(p, "/") && p != "/" && !strings.HasSuffix(p, "/") &&
		!strings.Contains(p, "//") && !strings.ContainsRune(p, 0) && !hasDot(p)
}

var (
	errNotOwned = errors.New("Trash directory must be a real directory owned by the current user.")
	errWritable = errors.New("Trash directory must not be writable by group or others.")
)

// 只供 fstat、往上走 .. 與 readlink 使用；O_PATH 不需讀取權限（祖先可為 0711）
const walkFlags = oPath | syscall.O_DIRECTORY | syscall.O_CLOEXEC

// 建立（如缺）並開啟自己擁有、群組與其他人不可寫入的真實目錄
func ensureDir(parent int, name string) (int, error) {
	if err := syscall.Mkdirat(parent, name, 0700); err != nil && err != syscall.EEXIST {
		return -1, err
	}
	fd, err := syscall.Openat(parent, name, dirFlags, 0)
	if err != nil {
		return -1, err
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil {
		syscall.Close(fd)
		return -1, err
	}
	if !isDir(&st) || int(st.Uid) != syscall.Getuid() {
		syscall.Close(fd)
		return -1, errNotOwned
	}
	if st.Mode&0022 != 0 {
		syscall.Close(fd)
		return -1, errWritable
	}
	return fd, nil
}

// 收集目錄自身與所有上層目錄的身分，用來拒絕把垃圾桶或其上層丟進垃圾桶
func guard(set map[fileID]bool, fd int) error {
	cur, err := syscall.Openat(fd, ".", walkFlags, 0)
	if err != nil {
		return err
	}
	for {
		var st, up syscall.Stat_t
		if err := syscall.Fstat(cur, &st); err != nil {
			syscall.Close(cur)
			return err
		}
		set[idOf(&st)] = true
		next, err := syscall.Openat(cur, "..", walkFlags, 0)
		syscall.Close(cur)
		if err != nil {
			return err
		}
		if err := syscall.Fstat(next, &up); err != nil {
			syscall.Close(next)
			return err
		}
		if idOf(&up) == idOf(&st) {
			syscall.Close(next)
			return nil
		}
		cur = next
	}
}

// 在垃圾桶基底目錄內備妥 files 與 info
func prepare(base int, topdir string) (*trashDir, error) {
	files, err := ensureDir(base, "files")
	if err != nil {
		return nil, err
	}
	info, err := ensureDir(base, "info")
	if err != nil {
		syscall.Close(files)
		return nil, err
	}
	t := &trashDir{files: files, info: info, topdir: topdir, guarded: map[fileID]bool{}}
	var st syscall.Stat_t
	if err := syscall.Fstat(files, &st); err != nil {
		t.close()
		return nil, err
	}
	t.dev = uint64(st.Dev)
	for _, fd := range []int{files, info} {
		if err := guard(t.guarded, fd); err != nil {
			t.close()
			return nil, err
		}
	}
	return t, nil
}

func homeTrash() (*trashDir, error) {
	data := os.Getenv("XDG_DATA_HOME")
	if !filepath.IsAbs(data) {
		home := os.Getenv("HOME")
		if !filepath.IsAbs(home) {
			return nil, errors.New("HOME must be an absolute path.")
		}
		if info, err := os.Stat(home); err != nil || !info.IsDir() {
			return nil, errors.New("HOME must be an existing directory.")
		}
		data = filepath.Join(home, ".local", "share")
	}
	failure := errors.New("Home Trash directory must be a real directory owned by the current user.")
	if err := os.MkdirAll(data, 0700); err != nil {
		return nil, failure
	}
	dfd, err := syscall.Open(data, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, failure
	}
	defer syscall.Close(dfd)
	base, err := ensureDir(dfd, "Trash")
	if err != nil {
		return nil, homeError(err, failure)
	}
	defer syscall.Close(base)
	t, err := prepare(base, "")
	if err != nil {
		return nil, homeError(err, failure)
	}
	return t, nil
}

func homeError(err, failure error) error {
	if err == errWritable {
		return errors.New("Home Trash directory must not be writable by group or others.")
	}
	return failure
}

// 經 /proc 取得目錄的實際絕對路徑
func fdPath(fd int) (string, error) {
	p, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(fd))
	if err != nil {
		return "", err
	}
	if !strings.HasPrefix(p, "/") || strings.HasSuffix(p, " (deleted)") {
		return "", errors.New("unreachable directory")
	}
	return p, nil
}

// 從父目錄沿 .. 往上，直到裝置改變或到達根目錄；回傳的 O_PATH fd 只作 *at 呼叫的 dirfd 與 readlink
func findTop(parent int, dev uint64) (int, error) {
	cur, err := syscall.Openat(parent, ".", walkFlags, 0)
	if err != nil {
		return -1, err
	}
	for {
		up, err := syscall.Openat(cur, "..", walkFlags, 0)
		if err != nil {
			syscall.Close(cur)
			return -1, err
		}
		var st, ust syscall.Stat_t
		if syscall.Fstat(cur, &st) != nil || syscall.Fstat(up, &ust) != nil {
			syscall.Close(cur)
			syscall.Close(up)
			return -1, errors.New("cannot inspect filesystem top directory")
		}
		if uint64(ust.Dev) != dev || idOf(&ust) == idOf(&st) {
			syscall.Close(up)
			return cur, nil
		}
		syscall.Close(cur)
		cur = up
	}
}

// 依規格：先試 $topdir/.Trash/$uid（.Trash 須為有 sticky 位元的真實目錄），再試 $topdir/.Trash-$uid
func topTrash(parent int, dev uint64) (*trashDir, error) {
	unusable := errors.New("No usable Trash directory on the source filesystem.")
	top, err := findTop(parent, dev)
	if err != nil {
		return nil, unusable
	}
	defer syscall.Close(top)
	topdir, err := fdPath(top)
	if err != nil {
		return nil, unusable
	}
	uid := strconv.Itoa(syscall.Getuid())
	var reason error
	try := func(dir int, name string) *trashDir {
		base, err := ensureDir(dir, name)
		if err != nil {
			reason = err
			return nil
		}
		defer syscall.Close(base)
		t, err := prepare(base, topdir)
		if err != nil {
			reason = err
			return nil
		}
		if t.dev != dev {
			t.close()
			return nil
		}
		return t
	}
	if shared, err := syscall.Openat(top, ".Trash", dirFlags, 0); err == nil {
		var st syscall.Stat_t
		ok := syscall.Fstat(shared, &st) == nil && isDir(&st) && st.Mode&syscall.S_ISVTX != 0
		var t *trashDir
		if ok {
			t = try(shared, uid)
		}
		syscall.Close(shared)
		if t != nil {
			return t, nil
		}
	}
	if t := try(top, ".Trash-"+uid); t != nil {
		return t, nil
	}
	if reason == errNotOwned || reason == errWritable {
		return nil, fmt.Errorf("No usable Trash directory on the source filesystem: %v", reason)
	}
	return nil, unusable
}

// RFC 2396 百分比編碼；保留 unreserved 字元與 "/"
func encodePath(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		c := p[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()/", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// fsync 目錄；不支援時（EINVAL）略過
func syncLenient(fd int) error {
	if err := syscall.Fsync(fd); err != nil && err != syscall.EINVAL {
		return err
	}
	return nil
}

func trashOne(p string, home *trashDir) error {
	dir, leaf := parentOf(p), lastPart(p)
	// 父目錄以一般方式開啟（祖先可為符號連結），葉節點不跟隨連結
	parent, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("Cannot open the parent directory of %s: %v.", p, err)
	}
	defer syscall.Close(parent)
	var st, pst syscall.Stat_t
	if err := fstatat(parent, leaf, &st); err != nil {
		if err == syscall.ENOENT {
			return fmt.Errorf("Trash source does not exist: %s", p)
		}
		return fmt.Errorf("Cannot inspect trash source %s: %v.", p, err)
	}
	if err := syscall.Fstat(parent, &pst); err != nil {
		return fmt.Errorf("Cannot inspect the parent directory of %s: %v.", p, err)
	}
	target := home
	if uint64(pst.Dev) != home.dev {
		if target, err = topTrash(parent, uint64(pst.Dev)); err != nil {
			return err
		}
		defer target.close()
	}
	if isDir(&st) && (home.guarded[idOf(&st)] || target.guarded[idOf(&st)]) {
		return errors.New("Refusing to move a Trash directory or one of its parents to the Trash.")
	}
	original := p
	if target.topdir != "" {
		real, err := fdPath(parent)
		if err != nil {
			return fmt.Errorf("Cannot resolve the location of %s.", p)
		}
		full := strings.TrimSuffix(real, "/") + "/" + leaf
		switch {
		case target.topdir == "/":
			original = full[1:]
		case strings.HasPrefix(full, target.topdir+"/"):
			original = full[len(target.topdir)+1:]
		default:
			return fmt.Errorf("Cannot resolve the location of %s.", p)
		}
	}
	content := []byte("[Trash Info]\nPath=" + encodePath(original) + "\nDeletionDate=" + time.Now().Format("2006-01-02T15:04:05") + "\n")
	for i := 1; i <= maxNames; i++ {
		name := leaf
		if i > 1 {
			name = leaf + "." + strconv.Itoa(i)
		}
		infoName := name + ".trashinfo"
		fd, err := syscall.Openat(target.info, infoName, syscall.O_CREAT|syscall.O_EXCL|syscall.O_WRONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
		if err == syscall.EEXIST {
			continue
		}
		if err != nil {
			return fmt.Errorf("Cannot create Trash info for %s: %v.", p, err)
		}
		err = writeAll(fd, content)
		if err == nil {
			err = syscall.Fsync(fd)
		}
		if cerr := syscall.Close(fd); err == nil {
			err = cerr
		}
		if err != nil {
			unlinkat(target.info, infoName, 0)
			return fmt.Errorf("Cannot write Trash info for %s: %v.", p, err)
		}
		err = renameExclusive(parent, leaf, target.files, name)
		if err == syscall.EEXIST {
			unlinkat(target.info, infoName, 0)
			continue
		}
		if err != nil {
			unlinkat(target.info, infoName, 0)
			return fmt.Errorf("Cannot move %s to the Trash: %v.", p, err)
		}
		for _, fd := range []int{target.files, target.info, parent} {
			if err := syncLenient(fd); err != nil {
				return fmt.Errorf("Trash directories could not be synchronized after moving %s: %v.", p, err)
			}
		}
		return nil
	}
	return fmt.Errorf("Too many Trash items share the name of %s.", p)
}

func runTrash(paths []string) error {
	for _, p := range paths {
		if !validTrashPath(p) {
			return errors.New("Trash paths must be normalized absolute paths other than the filesystem root.")
		}
	}
	home, err := homeTrash()
	if err != nil {
		return err
	}
	defer home.close()
	for _, p := range paths {
		if err := trashOne(p, home); err != nil {
			return err
		}
	}
	return nil
}
