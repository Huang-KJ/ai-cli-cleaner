//go:build linux

package main

// 忠實移植 native/claims.m；訊息文字、狀態機與檢查順序須與原版一致。

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"
)

const maxRecord = 16 * 1024 * 1024

type failure struct{ msg string }

func fail(msg string) { panic(failure{msg}) }

// 對應 Objective-C 的 @try/@catch：攔截所有 panic 並取得原因
func catch(fn func()) (msg string, failed bool) {
	defer func() {
		if r := recover(); r != nil {
			failed = true
			if f, ok := r.(failure); ok {
				msg = f.msg
			} else {
				msg = fmt.Sprint(r)
			}
		}
	}()
	fn()
	return "", false
}

// 對應 NSScanner scanUnsignedLongLong：略過前後空白，只接受十進位數字
func number(v any) uint64 {
	var text string
	switch x := v.(type) {
	case json.Number:
		text = string(x)
	case string:
		text = x
	default:
		fail("Invalid filesystem identity.")
	}
	text = strings.TrimFunc(text, unicode.IsSpace)
	if text == "" || strings.IndexFunc(text, func(r rune) bool { return r < '0' || r > '9' }) >= 0 {
		fail("Invalid filesystem identity.")
	}
	n, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		fail("Invalid filesystem identity.")
	}
	return n
}

// 對應 NSNumber/NSString 的 boolValue；其他型別在原版會丟例外
func boolField(m map[string]any, key string) bool {
	v, ok := m[key]
	if !ok {
		return false
	}
	switch x := v.(type) {
	case bool:
		return x
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil {
			fail("Invalid claim request.")
		}
		return f != 0
	case string:
		s := strings.TrimLeftFunc(x, unicode.IsSpace)
		s = strings.TrimLeft(s, "+-")
		s = strings.TrimLeft(s, "0")
		return s != "" && strings.ContainsRune("YyTt123456789", rune(s[0]))
	}
	fail("Invalid claim request.")
	return false
}

// 對應 intValue：缺少時為 0，無法解讀時視為紀錄無效
func intField(m map[string]any, key string) int64 {
	v, ok := m[key]
	if !ok {
		return 0
	}
	switch x := v.(type) {
	case bool:
		if x {
			return 1
		}
		return 0
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil {
			fail("Claim recovery record is invalid.")
		}
		return int64(f)
	case string:
		s := strings.TrimLeftFunc(x, unicode.IsSpace)
		end := 0
		if end < len(s) && (s[end] == '+' || s[end] == '-') {
			end++
		}
		for end < len(s) && s[end] >= '0' && s[end] <= '9' {
			end++
		}
		n, err := strconv.ParseInt(s[:end], 10, 64)
		if err != nil {
			return 0
		}
		return n
	}
	fail("Claim recovery record is invalid.")
	return 0
}

func mustString(v any) string {
	s, ok := v.(string)
	if !ok {
		fail("Claim paths must be normalized absolute paths.")
	}
	return s
}

// 對應 NSString lastPathComponent
func lastPart(p string) string {
	for len(p) > 1 && strings.HasSuffix(p, "/") {
		p = p[:len(p)-1]
	}
	if p == "/" {
		return p
	}
	return p[strings.LastIndex(p, "/")+1:]
}

// 對應 NSString stringByDeletingLastPathComponent
func parentOf(p string) string {
	for len(p) > 1 && strings.HasSuffix(p, "/") {
		p = p[:len(p)-1]
	}
	i := strings.LastIndex(p, "/")
	switch {
	case p == "/":
		return "/"
	case i < 0:
		return ""
	case i == 0:
		return "/"
	}
	return p[:i]
}

func hasDot(p string) bool {
	for _, part := range strings.Split(p, "/") {
		if part == "." || part == ".." {
			return true
		}
	}
	return false
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func same(st *syscall.Stat_t, identity any) bool {
	id, ok := identity.(map[string]any)
	if !ok {
		fail("Invalid filesystem identity.")
	}
	if uint64(st.Dev) != number(id["device"]) || uint64(st.Ino) != number(id["inode"]) {
		return false
	}
	if kind, ok := id["kind"]; ok {
		match := false
		if kind == "file" {
			match = isReg(st)
		} else if kind == "directory" {
			match = isDir(st)
		}
		if !match {
			return false
		}
	}
	if mode, ok := id["mode"]; ok && uint64(st.Mode&syscall.S_IFMT) != number(mode)&syscall.S_IFMT {
		return false
	}
	return !isLink(st)
}

func privateDir(fd int) {
	var st syscall.Stat_t
	if syscall.Fstat(fd, &st) != nil || !isDir(&st) || int(st.Uid) != syscall.Getuid() || st.Mode&0777 != 0700 {
		fail("Claim storage must be owned by the current user with mode 0700.")
	}
	// Linux POSIX ACL 存於 xattr；任一存在即拒絕
	for _, name := range []string{"system.posix_acl_access", "system.posix_acl_default"} {
		err := fgetxattr(fd, name)
		if err == nil {
			fail("Claim storage must not have an extended ACL.")
		}
		if err != syscall.ENODATA && err != syscall.ENOTSUP {
			fail("Claim storage ACL could not be checked.")
		}
	}
}

func trustedDir(fd int) {
	var st syscall.Stat_t
	if syscall.Fstat(fd, &st) != nil || (st.Uid != 0 && int(st.Uid) != syscall.Getuid()) ||
		(st.Mode&0022 != 0 && !(st.Uid == 0 && st.Mode&syscall.S_ISVTX != 0)) {
		fail("Claim storage ancestor is writable by an untrusted principal.")
	}
	// Linux POSIX ACL 的具名使用者、具名群組與擁有群組項目，其有效權限皆受 mask 限制，
	// 而 mask 即 mode 的 group 位元；上方已拒絕 group/other 寫入位元，故不另解析 ACL。
}

// 每層都從已開啟的父目錄取得，拒絕符號連結並核對預先固定的目錄身分。
func openDir(directory any, anchors any) int {
	dir, ok := directory.(string)
	if !ok || !strings.HasPrefix(dir, "/") || strings.Contains(dir, "//") || hasDot(dir) {
		fail("Claim paths must be normalized absolute paths.")
	}
	fd, err := syscall.Open("/", dirFlags, 0)
	if err != nil {
		fail("Cannot open filesystem root.")
	}
	done := false
	defer func() {
		if !done {
			syscall.Close(fd)
		}
	}()
	table := asMap(anchors)
	current := ""
	for _, part := range strings.Split(dir, "/") {
		if part == "" {
			continue
		}
		next, err := syscall.Openat(fd, part, dirFlags, 0)
		if err != nil {
			fail("A claim parent directory changed or was redirected.")
		}
		syscall.Close(fd)
		fd = next
		current += "/" + part
		expected, has := table[current]
		var st syscall.Stat_t
		if !has || syscall.Fstat(fd, &st) != nil || !same(&st, expected) {
			fail("A claim parent directory identity changed.")
		}
		if boolField(asMap(expected), "trusted") {
			trustedDir(fd)
		}
		if boolField(asMap(expected), "private") {
			privateDir(fd)
		}
	}
	done = true
	return fd
}

func syncDir(fd int) {
	if syscall.Fsync(fd) != nil {
		fail("Claim directory could not be synchronized; data was retained.")
	}
}

func uuid() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		fail("Claim recovery record could not be created.")
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%X-%X-%X-%X-%X", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

func save(stage int, record map[string]any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(record); err != nil {
		fail("Claim recovery record could not be encoded.")
	}
	data := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	name := "claim-" + uuid() + ".tmp"
	fd, err := syscall.Openat(stage, name, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0600)
	if err != nil {
		fail("Claim recovery record could not be created.")
	}
	func() {
		defer syscall.Close(fd)
		if writeAll(fd, data) != nil {
			fail("Claim recovery record could not be written.")
		}
		if syscall.Fsync(fd) != nil {
			fail("Claim recovery record could not be synchronized.")
		}
	}()
	// 原版即為一般 renameat；不依賴 renameat2
	if syscall.Renameat(stage, name, stage, "claim.json") != nil {
		fail("Claim recovery record could not be published.")
	}
	syncDir(stage)
}

// 解析單一 JSON 物件；拒絕無效 UTF-8 與尾端多餘內容
func decodeObject(data []byte) (map[string]any, bool) {
	if !utf8.Valid(data) {
		return nil, false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	var value any
	if dec.Decode(&value) != nil {
		return nil, false
	}
	var extra any
	if dec.Decode(&extra) != io.EOF {
		return nil, false
	}
	m, ok := value.(map[string]any)
	return m, ok
}

// targets 必須是物件陣列
func targetList(v any, msg string) []map[string]any {
	items, ok := v.([]any)
	if !ok {
		fail(msg)
	}
	list := make([]map[string]any, len(items))
	for i, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			fail(msg)
		}
		list[i] = m
	}
	return list
}

func load(stage int) map[string]any {
	fd, err := syscall.Openat(stage, "claim.json", syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		fail("Claim recovery record is missing.")
	}
	var data []byte
	func() {
		defer syscall.Close(fd)
		var st syscall.Stat_t
		if syscall.Fstat(fd, &st) != nil || !isReg(&st) || int(st.Uid) != syscall.Getuid() || uint64(st.Nlink) != 1 || st.Mode&0777 != 0600 || st.Size > maxRecord {
			fail("Claim recovery record is not private.")
		}
		block := make([]byte, 8192)
		for {
			n, err := syscall.Read(fd, block)
			if err == syscall.EINTR {
				continue
			}
			if err != nil {
				fail("Claim recovery record could not be read.")
			}
			if n <= 0 {
				break
			}
			data = append(data, block[:n]...)
		}
	}()
	record, ok := decodeObject(data)
	if !ok || intField(record, "formatVersion") != 1 {
		fail("Claim recovery record is invalid.")
	}
	targetList(record["targets"], "Claim recovery record is invalid.")
	return record
}

func absent(parent int, leaf string) {
	var st syscall.Stat_t
	// 空名稱在 Linux 會回 ENOENT，須視為異常
	if leaf == "" || fstatat(parent, leaf, &st) != syscall.ENOENT {
		fail("An unexpected object appeared at a claim or publish destination.")
	}
}

// missingParent ?: 來源父目錄
func parentDir(target map[string]any) string {
	if v, ok := target["missingParent"]; ok {
		return mustString(v)
	}
	return parentOf(mustString(target["source"]))
}

func leafName(target map[string]any) string {
	if v, ok := target["missingLeaf"]; ok {
		return mustString(v)
	}
	return lastPart(mustString(target["source"]))
}

func restore(original int, target map[string]any, anchors any) bool {
	_, failed := catch(func() {
		source, slot := mustString(target["source"]), mustString(target["slot"])
		parent := openDir(parentOf(source), anchors)
		defer syscall.Close(parent)
		if renameExclusive(original, slot, parent, lastPart(source)) != nil {
			fail("restore")
		}
		syncDir(parent)
		syncDir(original)
		target["state"] = "restored"
	})
	return !failed
}

func claim(stage int, record map[string]any) {
	anchors := record["anchors"]
	targets := targetList(record["targets"], "Invalid claim request.")
	if syscall.Mkdirat(stage, "original", 0700) != nil {
		fail("Claim original storage already exists or cannot be created.")
	}
	original, err := syscall.Openat(stage, "original", dirFlags, 0)
	if err != nil {
		fail("Claim original storage could not be opened.")
	}
	defer syscall.Close(original)
	privateDir(original)
	syncDir(stage)
	record["state"] = "claiming"
	save(stage, record)
	msg, failed := catch(func() {
		for _, target := range targets {
			func() {
				parent := openDir(parentDir(target), anchors)
				defer syscall.Close(parent)
				identity, has := target["identity"]
				if !has {
					absent(parent, leafName(target))
					target["state"] = "absent"
					save(stage, record)
					return
				}
				var storage, info syscall.Stat_t
				if syscall.Fstat(original, &storage) != nil || syscall.Fstat(parent, &info) != nil || storage.Dev != info.Dev {
					fail("Claim requires storage on the source filesystem.")
				}
				source, slot := mustString(target["source"]), mustString(target["slot"])
				if renameExclusive(parent, lastPart(source), original, slot) != nil {
					fail("Source claim failed; no replacement was overwritten.")
				}
				target["state"] = "claimed"
				syncDir(parent)
				syncDir(original)
				save(stage, record)
				var staged syscall.Stat_t
				if fstatat(original, slot, &staged) != nil || !same(&staged, identity) {
					fail("Claimed source identity changed; refusing to use the staged object.")
				}
			}()
		}
		record["state"] = "claimed"
		save(stage, record)
	})
	if !failed {
		return
	}
	restored := true
	for i := len(targets) - 1; i >= 0; i-- {
		if targets[i]["state"] == "claimed" && !restore(original, targets[i], anchors) {
			restored = false
		}
	}
	result := "could not restore every source without overwriting a new object"
	if restored {
		record["state"] = "restored"
		result = "completed"
	} else {
		record["state"] = "held"
	}
	record["failure"] = msg
	save(stage, record)
	fail(fmt.Sprintf("%s Recovery data was retained; rollback %s.", msg, result))
}

func publish(stage int, record, request map[string]any) {
	if record["state"] != "claimed" {
		fail("Claim is not ready to publish.")
	}
	anchors := record["anchors"]
	raw, hasRepl := request["replacements"]
	var replacements map[string]any
	if hasRepl {
		m, ok := raw.(map[string]any)
		if !ok {
			fail("Invalid claim request.")
		}
		replacements = m
	}
	directory := mustString(record["directory"])
	targets := targetList(record["targets"], "Claim recovery record is invalid.")
	// 所有目的地必須仍不存在；renameExclusive 再次保障檢查後的並行建立。
	for _, target := range targets {
		func() {
			parent := openDir(parentDir(target), anchors)
			defer syscall.Close(parent)
			absent(parent, leafName(target))
		}()
	}
	record["state"] = "publishing"
	if hasRepl {
		record["replacements"] = raw
	} else {
		delete(record, "replacements")
	}
	save(stage, record)
	msg, failed := catch(func() {
		for _, target := range targets {
			source := mustString(target["source"])
			value, has := replacements[source]
			if !has {
				continue
			}
			replacement, ok := value.(map[string]any)
			if !ok {
				fail("Publish inputs must be private work files.")
			}
			workValue, has := replacement["path"]
			if !has {
				continue
			}
			work := mustString(workValue)
			if _, ok := target["missingParent"]; ok {
				fail("Cannot publish into an unapproved newly created parent directory.")
			}
			prefix := directory + "/work/"
			if !strings.HasPrefix(work, prefix) || strings.Contains(work, "//") || hasDot(work) {
				fail("Publish inputs must be private work files.")
			}
			workParent := openDir(parentOf(work), request["workAnchors"])
			parent := -1
			func() {
				defer func() {
					syscall.Close(workParent)
					if parent >= 0 {
						syscall.Close(parent)
					}
				}()
				privateDir(workParent)
				var info syscall.Stat_t
				if fstatat(workParent, lastPart(work), &info) != nil || !same(&info, replacement["identity"]) || !isReg(&info) ||
					int(info.Uid) != syscall.Getuid() || uint64(info.Nlink) != 1 || info.Mode&0777 != 0600 {
					fail("Publish work file must be a private single-link regular file.")
				}
				fd, err := syscall.Openat(workParent, lastPart(work), syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
				if err != nil {
					fail("Publish work file could not be synchronized.")
				}
				synced := syscall.Fsync(fd)
				syscall.Close(fd)
				if synced != nil {
					fail("Publish work file could not be synchronized.")
				}
				parent = openDir(parentOf(source), anchors)
				if renameExclusive(workParent, lastPart(work), parent, lastPart(source)) != nil {
					fail("Publish failed; an existing destination was not overwritten.")
				}
				target["published"] = true
				syncDir(workParent)
				syncDir(parent)
				save(stage, record)
			}()
		}
		for _, target := range targets {
			func() {
				parent := openDir(parentDir(target), anchors)
				defer syscall.Close(parent)
				source := mustString(target["source"])
				value, has := replacements[source]
				if !has {
					absent(parent, leafName(target))
					return
				}
				var info syscall.Stat_t
				if fstatat(parent, lastPart(source), &info) != nil || !same(&info, asMap(value)["identity"]) {
					fail("Published file identity changed; original recovery data was retained.")
				}
			}()
		}
		record["state"] = "published"
		save(stage, record)
	})
	if failed {
		record["state"] = "partial"
		record["failure"] = msg
		save(stage, record)
		fail(msg)
	}
}

func trashed(stage int, record map[string]any) {
	if record["state"] != "claimed" {
		fail("Only verified claims may be marked trashed.")
	}
	original, err := syscall.Openat(stage, "original", dirFlags, 0)
	if err != nil {
		fail("Claim original storage is missing.")
	}
	func() {
		defer syscall.Close(original)
		privateDir(original)
		for _, target := range targetList(record["targets"], "Claim recovery record is invalid.") {
			if _, has := target["identity"]; has {
				absent(original, mustString(target["slot"]))
			}
		}
	}()
	record["state"] = "trashed"
	save(stage, record)
}

func rollback(stage int, record map[string]any) {
	original, err := syscall.Openat(stage, "original", dirFlags, 0)
	if err != nil {
		fail("Rollback original storage is missing.")
	}
	restored := true
	func() {
		defer syscall.Close(original)
		privateDir(original)
		targets := targetList(record["targets"], "Claim recovery record is invalid.")
		for i := len(targets) - 1; i >= 0; i-- {
			if targets[i]["state"] == "claimed" && !restore(original, targets[i], record["anchors"]) {
				restored = false
			}
		}
	}()
	if restored {
		record["state"] = "restored"
	} else {
		record["state"] = "held"
	}
	save(stage, record)
	if !restored {
		fail("Rollback could not restore sources without overwriting new objects; recovery data was retained.")
	}
}

// 處理一筆 claim 請求；失敗時以 failure panic 傳出原因
func handleClaims(input []byte) {
	if len(input) > maxRecord {
		fail("Claim request is too large.")
	}
	request, ok := decodeObject(input)
	if !ok {
		fail("Invalid claim request.")
	}
	directory, operation := request["directory"], request["operation"]
	stage := openDir(directory, request["anchors"])
	defer syscall.Close(stage)
	privateDir(stage)
	if operation == "claim" {
		anchors, hasAnchors := request["anchors"]
		targets, hasTargets := request["targets"]
		if !hasAnchors || !hasTargets {
			fail("Invalid claim request.")
		}
		targetList(targets, "Invalid claim request.")
		record := map[string]any{"formatVersion": json.Number("1"), "directory": directory, "anchors": anchors, "targets": targets}
		claim(stage, record)
		return
	}
	record := load(stage)
	if record["directory"] != directory {
		fail("Claim recovery directory does not match.")
	}
	switch operation {
	case "publish":
		publish(stage, record, request)
	case "trashed":
		trashed(stage, record)
	case "rollback":
		rollback(stage, record)
	default:
		fail("Unsupported claim operation.")
	}
}

func runClaims() int {
	msg, failed := catch(func() {
		input, err := io.ReadAll(io.LimitReader(os.Stdin, maxRecord+1))
		if err != nil {
			fail("Invalid claim request.")
		}
		handleClaims(input)
	})
	if failed {
		fmt.Fprintln(os.Stderr, msg)
		return 1
	}
	fmt.Println(`{"ok":true}`)
	return 0
}
