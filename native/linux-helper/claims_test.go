//go:build linux

package main

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

type fixture struct {
	base, priv, stage, src string
	anchors                map[string]any
}

func ident(t *testing.T, p string) map[string]any {
	t.Helper()
	var st syscall.Stat_t
	if err := syscall.Lstat(p, &st); err != nil {
		t.Fatal(err)
	}
	kind := "other"
	switch {
	case isReg(&st):
		kind = "file"
	case isDir(&st):
		kind = "directory"
	case isLink(&st):
		kind = "symlink"
	}
	return map[string]any{"device": strconv.FormatUint(uint64(st.Dev), 10), "inode": strconv.FormatUint(st.Ino, 10),
		"kind": kind, "mode": strconv.FormatUint(uint64(st.Mode), 10)}
}

// 比照 TypeScript capture()：逐層記錄目錄身分
func addAnchors(t *testing.T, anchors map[string]any, dir string, trusted bool, priv string) {
	t.Helper()
	cur := ""
	for _, part := range strings.Split(dir, "/") {
		if part == "" {
			continue
		}
		cur += "/" + part
		entry := ident(t, cur)
		entry["kind"] = "directory"
		delete(entry, "mode")
		if prior, ok := anchors[cur].(map[string]any); ok && prior["trusted"] == true {
			entry["trusted"] = true
		}
		if trusted {
			entry["trusted"] = true
		}
		if priv != "" && (cur == priv || strings.HasPrefix(cur, priv+"/")) {
			entry["private"] = true
		}
		anchors[cur] = entry
	}
}

func setup(t *testing.T) *fixture {
	base := t.TempDir()
	// Debian 的 pam umask 可能是 002，使暫存目錄帶群組寫入位元
	must(t, os.Chmod(base, 0755))
	f := &fixture{base: base, priv: base + "/priv", stage: base + "/priv/stage", src: base + "/src", anchors: map[string]any{}}
	must(t, os.Mkdir(f.priv, 0700))
	must(t, os.Mkdir(f.stage, 0700))
	must(t, os.Mkdir(f.src, 0755))
	must(t, os.WriteFile(f.src+"/a.txt", []byte("old"), 0644))
	addAnchors(t, f.anchors, f.stage, true, f.priv)
	addAnchors(t, f.anchors, f.src, false, f.priv)
	return f
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func call(t *testing.T, req map[string]any) (string, bool) {
	t.Helper()
	data, err := json.Marshal(req)
	must(t, err)
	return catch(func() { handleClaims(data) })
}

func (f *fixture) target(t *testing.T, name, slot string) map[string]any {
	return map[string]any{"source": f.src + "/" + name, "slot": slot, "identity": ident(t, f.src+"/"+name)}
}

func (f *fixture) req(op string, extra map[string]any) map[string]any {
	req := map[string]any{"operation": op, "directory": f.stage, "anchors": f.anchors}
	for k, v := range extra {
		req[k] = v
	}
	return req
}

func (f *fixture) record(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile(f.stage + "/claim.json")
	must(t, err)
	var rec map[string]any
	must(t, json.Unmarshal(data, &rec))
	return rec
}

func readText(t *testing.T, p string) string {
	t.Helper()
	data, err := os.ReadFile(p)
	must(t, err)
	return string(data)
}

func exists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

func (f *fixture) claimA(t *testing.T) {
	t.Helper()
	targets := []any{f.target(t, "a.txt", "000-a.txt"), map[string]any{"source": f.src + "/b.txt", "slot": "001-b.txt"}}
	if msg, failed := call(t, f.req("claim", map[string]any{"targets": targets})); failed {
		t.Fatalf("claim failed: %s", msg)
	}
}

func TestClaimPublish(t *testing.T) {
	f := setup(t)
	f.claimA(t)
	rec := f.record(t)
	if rec["state"] != "claimed" || exists(f.src+"/a.txt") || readText(t, f.stage+"/original/000-a.txt") != "old" {
		t.Fatalf("unexpected claim result: %v", rec["state"])
	}
	if rec["targets"].([]any)[1].(map[string]any)["state"] != "absent" {
		t.Fatal("missing target should be absent")
	}
	work := f.stage + "/work/a.txt"
	must(t, os.Mkdir(f.stage+"/work", 0700))
	must(t, os.WriteFile(work, []byte("new"), 0600))
	workAnchors := map[string]any{}
	addAnchors(t, workAnchors, f.stage+"/work", false, f.priv)
	repl := map[string]any{f.src + "/a.txt": map[string]any{"path": work, "identity": ident(t, work)}}
	if msg, failed := call(t, f.req("publish", map[string]any{"replacements": repl, "workAnchors": workAnchors})); failed {
		t.Fatalf("publish failed: %s", msg)
	}
	rec = f.record(t)
	if rec["state"] != "published" || readText(t, f.src+"/a.txt") != "new" || exists(work) {
		t.Fatalf("unexpected publish result: %v", rec["state"])
	}
	if rec["targets"].([]any)[0].(map[string]any)["published"] != true {
		t.Fatal("published flag missing")
	}
}

func TestPublishDoesNotOverwrite(t *testing.T) {
	f := setup(t)
	f.claimA(t)
	must(t, os.WriteFile(f.src+"/a.txt", []byte("intruder"), 0644))
	work := f.stage + "/work/a.txt"
	must(t, os.Mkdir(f.stage+"/work", 0700))
	must(t, os.WriteFile(work, []byte("new"), 0600))
	workAnchors := map[string]any{}
	addAnchors(t, workAnchors, f.stage+"/work", false, f.priv)
	repl := map[string]any{f.src + "/a.txt": map[string]any{"path": work, "identity": ident(t, work)}}
	msg, failed := call(t, f.req("publish", map[string]any{"replacements": repl, "workAnchors": workAnchors}))
	if !failed || msg != "An unexpected object appeared at a claim or publish destination." {
		t.Fatalf("expected refusal, got %q", msg)
	}
	if readText(t, f.src+"/a.txt") != "intruder" || f.record(t)["state"] != "claimed" {
		t.Fatal("destination was modified")
	}
}

func TestClaimRollback(t *testing.T) {
	f := setup(t)
	f.claimA(t)
	if msg, failed := call(t, f.req("rollback", nil)); failed {
		t.Fatalf("rollback failed: %s", msg)
	}
	if f.record(t)["state"] != "restored" || readText(t, f.src+"/a.txt") != "old" {
		t.Fatal("rollback did not restore")
	}
}

func TestRollbackKeepsNewObject(t *testing.T) {
	f := setup(t)
	f.claimA(t)
	must(t, os.WriteFile(f.src+"/a.txt", []byte("new object"), 0644))
	msg, failed := call(t, f.req("rollback", nil))
	if !failed || msg != "Rollback could not restore sources without overwriting new objects; recovery data was retained." {
		t.Fatalf("unexpected rollback result %q", msg)
	}
	if f.record(t)["state"] != "held" || readText(t, f.src+"/a.txt") != "new object" || readText(t, f.stage+"/original/000-a.txt") != "old" {
		t.Fatal("rollback overwrote a new object")
	}
}

func TestClaimTrashed(t *testing.T) {
	f := setup(t)
	f.claimA(t)
	msg, failed := call(t, f.req("trashed", nil))
	if !failed || msg != "An unexpected object appeared at a claim or publish destination." {
		t.Fatalf("trashed must require the slot to be gone, got %q", msg)
	}
	must(t, os.Rename(f.stage+"/original/000-a.txt", f.base+"/gone"))
	if msg, failed := call(t, f.req("trashed", nil)); failed {
		t.Fatalf("trashed failed: %s", msg)
	}
	if f.record(t)["state"] != "trashed" {
		t.Fatal("state not trashed")
	}
	if msg, _ := call(t, f.req("publish", nil)); msg != "Claim is not ready to publish." {
		t.Fatalf("got %q", msg)
	}
}

func TestSymlinkParentRejected(t *testing.T) {
	f := setup(t)
	dir := f.base + "/d"
	must(t, os.Mkdir(dir, 0755))
	must(t, os.WriteFile(dir+"/a.txt", []byte("old"), 0644))
	addAnchors(t, f.anchors, dir, false, f.priv)
	target := map[string]any{"source": dir + "/a.txt", "slot": "000-a.txt", "identity": ident(t, dir+"/a.txt")}
	// 準備後把父目錄換成符號連結
	must(t, os.Rename(dir, f.base+"/d2"))
	must(t, os.Symlink(f.base+"/d2", dir))
	msg, failed := call(t, f.req("claim", map[string]any{"targets": []any{target}}))
	if !failed || msg != "A claim parent directory changed or was redirected. Recovery data was retained; rollback completed." {
		t.Fatalf("unexpected result %q", msg)
	}
	if readText(t, f.base+"/d2/a.txt") != "old" || f.record(t)["state"] != "restored" {
		t.Fatal("source moved through symlink")
	}
}

func TestIdentityMismatchRestored(t *testing.T) {
	f := setup(t)
	must(t, os.WriteFile(f.src+"/other.txt", []byte("x"), 0644))
	target := f.target(t, "a.txt", "000-a.txt")
	target["identity"] = ident(t, f.src+"/other.txt")
	msg, failed := call(t, f.req("claim", map[string]any{"targets": []any{target}}))
	if !failed || msg != "Claimed source identity changed; refusing to use the staged object. Recovery data was retained; rollback completed." {
		t.Fatalf("unexpected result %q", msg)
	}
	rec := f.record(t)
	if rec["state"] != "restored" || readText(t, f.src+"/a.txt") != "old" || exists(f.stage+"/original/000-a.txt") {
		t.Fatal("source was not restored")
	}
	if !strings.HasPrefix(rec["failure"].(string), "Claimed source identity changed") {
		t.Fatal("failure not recorded")
	}
}

func TestClaimSlotNotOverwritten(t *testing.T) {
	f := setup(t)
	must(t, os.WriteFile(f.src+"/c.txt", []byte("c"), 0644))
	targets := []any{f.target(t, "a.txt", "000-x"), f.target(t, "c.txt", "000-x")}
	msg, failed := call(t, f.req("claim", map[string]any{"targets": targets}))
	if !failed || msg != "Source claim failed; no replacement was overwritten. Recovery data was retained; rollback completed." {
		t.Fatalf("unexpected result %q", msg)
	}
	if readText(t, f.src+"/a.txt") != "old" || readText(t, f.src+"/c.txt") != "c" {
		t.Fatal("sources were not preserved")
	}
}

func TestClaimRequestValidation(t *testing.T) {
	f := setup(t)
	cases := map[string]string{
		`{"operation":`: "Invalid claim request.",
		`[]`:            "Invalid claim request.",
		`{"operation":"claim","directory":"relative","anchors":{}}`:             "Claim paths must be normalized absolute paths.",
		`{"operation":"claim","directory":"` + f.stage + `/../x","anchors":{}}`: "Claim paths must be normalized absolute paths.",
		`{"operation":"claim","directory":"` + f.stage + `","anchors":{}}`:      "A claim parent directory identity changed.",
	}
	for input, want := range cases {
		if msg, _ := catch(func() { handleClaims([]byte(input)) }); msg != want {
			t.Errorf("%s: got %q want %q", input, msg, want)
		}
	}
	if msg, _ := call(t, f.req("publish", nil)); msg != "Claim recovery record is missing." {
		t.Errorf("got %q", msg)
	}
	f.claimA(t)
	if msg, _ := call(t, f.req("unknown", nil)); msg != "Unsupported claim operation." {
		t.Errorf("got %q", msg)
	}
	if msg, _ := call(t, f.req("claim", map[string]any{"targets": []any{}})); msg != "Claim original storage already exists or cannot be created." {
		t.Errorf("got %q", msg)
	}
}

func TestNumberParsing(t *testing.T) {
	if number(json.Number("42")) != 42 || number(" 7 ") != 7 || number("18446744073709551615") != 18446744073709551615 {
		t.Fatal("valid numbers rejected")
	}
	for _, bad := range []any{"-1", "1.5", "x", "", nil, true, "18446744073709551616", json.Number("1e3")} {
		if msg, failed := catch(func() { number(bad) }); !failed || msg != "Invalid filesystem identity." {
			t.Errorf("%v accepted", bad)
		}
	}
}

func TestPrivateDirRejectsACL(t *testing.T) {
	dir := t.TempDir() + "/acl"
	must(t, os.Mkdir(dir, 0700))
	// POSIX ACL v2：user::rwx, user:12345:rwx, group::---, mask::---, other::---
	buf := binary.LittleEndian.AppendUint32(nil, 2)
	for _, e := range [][3]uint32{{0x01, 7, 0xffffffff}, {0x02, 7, 12345}, {0x04, 0, 0xffffffff}, {0x10, 0, 0xffffffff}, {0x20, 0, 0xffffffff}} {
		buf = binary.LittleEndian.AppendUint16(buf, uint16(e[0]))
		buf = binary.LittleEndian.AppendUint16(buf, uint16(e[1]))
		buf = binary.LittleEndian.AppendUint32(buf, e[2])
	}
	if err := syscall.Setxattr(dir, "system.posix_acl_access", buf, 0); err != nil {
		t.Skipf("POSIX ACL unavailable: %v", err)
	}
	info, err := os.Stat(dir)
	must(t, err)
	if info.Mode().Perm() != 0700 {
		t.Fatalf("mode changed to %v", info.Mode().Perm())
	}
	fd, err := syscall.Open(dir, dirFlags, 0)
	must(t, err)
	defer syscall.Close(fd)
	if msg, _ := catch(func() { privateDir(fd) }); msg != "Claim storage must not have an extended ACL." {
		t.Fatalf("got %q", msg)
	}
	clean := filepath.Join(filepath.Dir(dir), "clean")
	must(t, os.Mkdir(clean, 0700))
	cfd, err := syscall.Open(clean, dirFlags, 0)
	must(t, err)
	defer syscall.Close(cfd)
	if msg, failed := catch(func() { privateDir(cfd) }); failed {
		t.Fatalf("clean dir rejected: %s", msg)
	}
}
