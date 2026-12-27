import { fixtureTrash, fixtureTemp } from "./helpers/fixture-trash.js";
import { chmod, link, mkdir, open, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readProcProcesses } from "../src/fs/agent-processes.js";
import {
  assertLinuxClaimMounts,
  findOpenPaths,
  getLsofFailureResult,
  parseLsofOutput,
  parseUnreadableMountWarnings
} from "../src/fs/open-files.js";

const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((dir) => fixtureTrash(dir, { recursive: true, force: true }))
  );
});

describe("open file detection", () => {
  it("recognizes an open file reported using its canonical path", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-open-"));
    tempDirectories.push(root);
    await mkdir(path.join(root, "actual"), { recursive: true });
    await symlink(path.join(root, "actual"), path.join(root, "alias"));
    const file = path.join(root, "alias", "active.log");
    await writeFile(file, "active");
    const canonical = await realpath(file);
    const runner = vi.fn(async () => ({ supported: true, stdout: `n${canonical}\n` }));
    expect(await findOpenPaths([file], "darwin", runner)).toEqual({
      supported: true, openPaths: [file]
    });
  });

  it("parses literal path names and deduplicates lsof output", () => {
    const first = "/tmp/name with spaces/state.db";
    const second = "/tmp/state\0db";
    const output = `p100\nf1\nn${first}\nf2\nn${first}\nf3\nn/unrelated\nf4\nn${second}\n`;

    expect(parseLsofOutput(output)).toEqual([first, "/unrelated", second]);
  });

  it("reports unsupported platforms without invoking lsof", async () => {
    await expect(findOpenPaths(["/tmp/state.db"], "win32")).resolves.toEqual({
      supported: false,
      openPaths: []
    });
  });

  it("checks files directly and directory contents recursively", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-open-"));
    const directory = path.join(root, "sessions");
    const file = path.join(root, "state.db");
    const openChild = path.join(directory, "active.jsonl");
    await mkdir(directory, { recursive: true });
    await writeFile(file, "db");
    await writeFile(openChild, "session");
    tempDirectories.push(root);
    const runner = vi.fn(async (args: string[]) => ({
      supported: true,
      stdout: args.includes("+D") ? `n${openChild}\n` : `n${file}\n`
    }));

    const result = await findOpenPaths([file, directory], "darwin", runner);

    expect(result.openPaths).toEqual([file, openChild]);
    expect(runner).toHaveBeenCalledWith(["-nP", "-Fn", "--", file]);
    expect(runner).toHaveBeenCalledWith(["-nP", "-Fn", "+D", directory]);
  });

  it("deduplicates inputs, skips missing paths, and treats a directory link as a file", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-open-"));
    tempDirectories.push(root);
    const directory = path.join(root, "sessions");
    const file = path.join(root, "state.db");
    const link = path.join(root, "sessions-link");
    const missing = path.join(root, "missing");
    await mkdir(directory);
    await writeFile(file, "db");
    await symlink(directory, link);
    const runner = vi.fn(async () => ({ supported: true, stdout: "" }));

    await expect(findOpenPaths([directory, file, link, file, missing, directory], "darwin", runner))
      .resolves.toEqual({ supported: true, openPaths: [] });
    expect(runner.mock.calls).toEqual([
      [["-nP", "-Fn", "--", file, link]],
      [["-nP", "-Fn", "+D", directory]]
    ]);
    await expect(findOpenPaths([missing, missing], "linux", undefined, path.join(root, "absent-proc")))
      .resolves.toEqual({ supported: true, openPaths: [] });
  });

  it("does not mistake lsof errors for an empty open-file result", () => {
    expect(
      getLsofFailureResult({ code: 1, stdout: "", stderr: "permission denied" })
    ).toEqual({ supported: false, stdout: "" });
    expect(
      getLsofFailureResult({ code: 1, stdout: "n/tmp/open.db\n", stderr: "" })
    ).toEqual({ supported: true, stdout: "n/tmp/open.db\n" });
    expect(getLsofFailureResult({ code: "ENOENT" })).toEqual({
      supported: false,
      stdout: ""
    });
  });

  it("narrows error objects without treating unknown exit codes or output types as text", () => {
    expect(getLsofFailureResult(null)).toBeUndefined();
    expect(getLsofFailureResult("failure")).toBeUndefined();
    expect(getLsofFailureResult({ code: "1" })).toBeUndefined();
    expect(getLsofFailureResult({ code: 2, stdout: "n/tmp/open.db\n" })).toBeUndefined();
    expect(getLsofFailureResult({ code: 1, stdout: Buffer.from("unrecognized"), stderr: 42 }))
      .toEqual({ supported: true, stdout: "" });
  });

  it("recognizes only complete lsof warnings about file systems it cannot stat", () => {
    // 其他帳號掛載的磁碟映像會讓 lsof 每次都輸出此警告。
    const warning = (mount: string) => `lsof: WARNING: can't stat() hfs file system ${mount}\n` +
      "      Output information may be incomplete.\n      assuming \"dev=100000c\" from mount table\n";
    const other = "/private/var/folders/zz/other-user/T/Update Image";
    expect(parseUnreadableMountWarnings("")).toEqual([]);
    expect(parseUnreadableMountWarnings(warning(other))).toEqual([other]);
    expect(parseUnreadableMountWarnings(`${warning(other)}${warning("/Volumes/Share")}`)).toEqual([other, "/Volumes/Share"]);
    expect(parseUnreadableMountWarnings(`${warning(other)}lsof: status error on /tmp/state.db: Permission denied\n`)).toBeUndefined();
    expect(parseUnreadableMountWarnings("      Output information may be incomplete.\n")).toBeUndefined();
    expect(parseUnreadableMountWarnings("lsof: WARNING: can't stat() hfs file system relative/mount\n")).toBeUndefined();
    expect(getLsofFailureResult({ code: 1, stdout: "", stderr: warning(other) }))
      .toEqual({ supported: true, stdout: "", unreadableMounts: [other] });
  });

  it("ignores unreadable mounts only when they are unrelated to the checked paths", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-open-"));
    tempDirectories.push(root);
    const directory = path.join(root, "sessions");
    const file = path.join(root, "state.db");
    await mkdir(directory);
    await writeFile(file, "db");
    const canonicalRoot = await realpath(root);
    const check = (mount: string) => findOpenPaths([file, directory], "darwin",
      vi.fn(async () => ({ supported: true, stdout: "", unreadableMounts: [mount] })));

    await expect(check("/private/var/folders/zz/other-user/T/Update Image")).resolves.toEqual({ supported: true, openPaths: [] });
    await expect(check(canonicalRoot)).resolves.toEqual({ supported: false, openPaths: [] });
    await expect(check(path.join(canonicalRoot, "sessions", "mounted"))).resolves.toEqual({ supported: false, openPaths: [] });
    await expect(check("/")).resolves.toEqual({ supported: false, openPaths: [] });
  });

  it("checks large file selections in bounded batches and retains late open results", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-open-"));
    tempDirectories.push(root);
    const files = Array.from({ length: 65 }, (_, index) => path.join(root, `${index}.jsonl`));
    await Promise.all(files.map((file) => writeFile(file, "fixture")));
    const canonical = await realpath(files[64]!);
    const runner = vi.fn(async (args: string[]) => ({ supported: true,
      stdout: args.includes(files[64]!) ? `n${canonical}\n` : "" }));
    expect(await findOpenPaths(files, "darwin", runner)).toEqual({ supported: true, openPaths: [files[64]] });
    expect(runner.mock.calls.map(([args]) => args.length - 3)).toEqual([64, 1]);
    runner.mockImplementation(async (args) => ({ supported: !args.includes(files[64]!), stdout: "" }));
    expect(await findOpenPaths(files, "darwin", runner)).toEqual({ supported: false, openPaths: [] });
  });
});

describe("Linux procfs open file detection", () => {
  it.skipIf(process.platform !== "linux")("tracks a real descriptor through a hard link until close", async () => {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-proc-"));
    tempDirectories.push(root);
    // 只讀本測試行程的真實 procfs，避免依賴其他行程的狀態或權限。
    await symlink("/proc/self", path.join(root, String(process.pid)));
    await symlink("/proc/self", path.join(root, "self"));
    const [self] = await readProcProcesses(root);
    expect(self).toMatchObject({ pid: process.pid, uid: process.geteuid!(), ppid: process.ppid });
    const file = path.join(root, "open.db");
    const alias = path.join(root, "other.db");
    await writeFile(file, "data");
    await link(file, alias);
    const handle = await open(file, "r");
    try {
      expect(await findOpenPaths([alias], "linux", undefined, root)).toEqual({ supported: true, openPaths: [alias] });
    } finally { await handle.close(); }
    expect(await findOpenPaths([alias], "linux", undefined, root)).toEqual({ supported: true, openPaths: [] });
  });

  // 合成 proc 樹，讓 macOS 也能驗證 Linux 的比對語意。
  async function procFixture() {
    const root = await fixtureTemp(path.join(tmpdir(), "ai-cli-cleaner-proc-"));
    tempDirectories.push(root);
    const data = path.join(root, "data");
    const proc = path.join(root, "proc");
    await mkdir(path.join(data, "actual", "sessions"), { recursive: true });
    await symlink(path.join(data, "actual"), path.join(data, "alias"));
    await mkdir(proc);
    const canonicalData = await realpath(data);
    const addProcess = async (pid: string, links: Record<string, string>, maps = "") => {
      await mkdir(path.join(proc, pid, "fd"), { recursive: true });
      for (const [name, target] of Object.entries(links)) await symlink(target, path.join(proc, pid, name));
      await writeFile(path.join(proc, pid, "maps"), maps);
    };
    await mkdir(path.join(proc, "self"));
    const mountinfo = path.join(proc, "self", "mountinfo");
    await writeFile(mountinfo, "1 0 8:1 / / rw - ext4 /dev/root rw\n");
    return { root, data, proc, canonicalData, addProcess, mountinfo };
  }

  it("rejects Linux claims across bind mounts and parents containing a mount point", async () => {
    const { proc, mountinfo } = await procFixture();
    await writeFile(mountinfo, [
      "1 0 8:1 / / rw - ext4 /dev/root rw",
      "2 1 8:1 /original /user/my\\040sessions rw - ext4 /dev/root rw",
      "3 2 8:1 /other /user/my\\040sessions/nested rw - ext4 /dev/root rw"
    ].join("\n") + "\n");
    const recovery = "/user/.ai-cli-cleaner/recovery";
    await expect(assertLinuxClaimMounts(recovery, ["/user/my sessions/log"], proc)).rejects.toThrow(/same filesystem/i);
    await expect(assertLinuxClaimMounts(recovery, ["/user"], proc)).rejects.toThrow(/mount point/i);
    await expect(assertLinuxClaimMounts("/user/my sessions/recovery", ["/user/my sessions"], proc)).rejects.toThrow(/mount point/i);
    await expect(assertLinuxClaimMounts(recovery, ["/user/my sessions-old"], proc)).resolves.toBeUndefined();
    await expect(assertLinuxClaimMounts("/user/my sessions/recovery", ["/user/my sessions/log"], proc)).resolves.toBeUndefined();
    await writeFile(mountinfo, "invalid\n");
    await expect(assertLinuxClaimMounts(recovery, ["/user/other"], proc)).rejects.toThrow(/mount information/i);
  });

  it("reports the caller's file path when a descriptor uses the canonical path", async () => {
    const { data, proc, canonicalData, addProcess } = await procFixture();
    const file = path.join(data, "alias", "state.db");
    const other = path.join(data, "actual", "other.db");
    await writeFile(file, "db");
    await writeFile(other, "db");
    await addProcess("123", { "fd/3": path.join(canonicalData, "actual", "state.db"), "fd/4": "socket:[42]", cwd: "/" });
    expect(await findOpenPaths([file, other], "linux", undefined, proc)).toEqual({ supported: true, openPaths: [file] });
  });

  it("matches a file opened through another mount view by device and inode", async () => {
    const { data, proc, addProcess } = await procFixture();
    const file = path.join(data, "actual", "state.db");
    const other = path.join(data, "actual", "other.db");
    const view = path.join(data, "other-mount-view.db");
    await writeFile(file, "db");
    await writeFile(other, "db");
    // 硬連結模擬 bind mount 或容器中同一物件的另一條路徑。
    await link(file, view);
    await addProcess("123", { "fd/3": view, "fd/4": "pipe:[7]" });
    expect(await findOpenPaths([file, other], "linux", undefined, proc)).toEqual({ supported: true, openPaths: [file] });
  });

  it("checks descendant identities for descriptors and mappings outside the directory", async () => {
    const { data, proc, canonicalData, addProcess } = await procFixture();
    const root = path.join(canonicalData, "actual");
    const file = path.join(root, "sessions", "active.jsonl");
    const mapped = path.join(root, "sessions", "mapped.db");
    const view = path.join(data, "other-view.jsonl");
    await writeFile(file, "session");
    await link(file, view);
    await writeFile(mapped, "db");
    const { ino } = await stat(mapped, { bigint: true });
    await addProcess("123", { "fd/3": view }, `7f00-7f10 r--p 00000000 08:01 ${ino}  /elsewhere/view.db\n`);
    const result = await findOpenPaths([root], "linux", undefined, proc);
    expect(result.supported).toBe(true);
    expect(result.openPaths.sort()).toEqual([file, mapped].sort());
  });

  it("does not follow descendant symlinks to unrelated open files", async () => {
    const { data, proc, addProcess } = await procFixture();
    const root = path.join(data, "actual");
    const outside = path.join(data, "outside.db");
    await writeFile(outside, "db");
    await symlink(data, path.join(root, "sessions", "loop"));
    await symlink(outside, path.join(root, "sessions", "outside.db"));
    await addProcess("123", { "fd/3": outside });
    expect(await findOpenPaths([root], "linux", undefined, proc)).toEqual({ supported: true, openPaths: [] });
  });

  it("reports open paths inside a directory from descriptors, cwd, exe, and maps", async () => {
    const { data, proc, canonicalData, addProcess } = await procFixture();
    const directory = path.join(data, "alias", "sessions");
    const inside = path.join(canonicalData, "actual", "sessions");
    await addProcess("123", { "fd/3": `${inside}/active.jsonl`, "fd/4": `${inside}/removed.jsonl (deleted)` });
    await addProcess("456", { cwd: inside, exe: `${inside}/bin/agent (deleted)` },
      `7f00-7f10 r-xp 00000000 08:01 123                        ${inside}/lib name.so\n` +
      "7f10-7f20 rw-p 00000000 00:00 0                          [heap]\n" +
      `7f20-7f30 r--p 00000000 08:01 124                        ${canonicalData}/actual/outside.so\n`);
    const result = await findOpenPaths([directory], "linux", undefined, proc);
    expect(result.supported).toBe(true);
    expect(result.openPaths.sort()).toEqual([inside, `${inside}/active.jsonl`, `${inside}/bin/agent`, `${inside}/lib name.so`, `${inside}/removed.jsonl`].sort());
  });

  it("checks directory contents through bind mounts including subtrees and escaped spaces", async () => {
    const { data, canonicalData, proc, addProcess, mountinfo } = await procFixture();
    const directory = path.join(data, "alias", "sessions");
    const target = path.join(canonicalData, "actual").replaceAll(" ", "\\040");
    await writeFile(mountinfo, [
      "1 0 8:1 / / rw - ext4 /dev/root rw",
      `2 1 8:2 /work ${target} rw - ext4 /dev/work rw`,
      "3 1 8:2 /work/sessions /other\\040view rw - ext4 /dev/work rw",
      "4 1 8:3 /work/sessions /unrelated rw - ext4 /dev/other rw",
      "5 1 8:2 /work/sessions-old /sibling rw - ext4 /dev/work rw"
    ].join("\n") + "\n");
    await addProcess("123", { "fd/3": "/other view/active.log", "fd/4": "/unrelated/other.log", "fd/5": "/sibling/file" });
    expect(await findOpenPaths([directory], "linux", undefined, proc))
      .toEqual({ supported: true, openPaths: [path.join(canonicalData, "actual", "sessions", "active.log")] });
  });

  it.each(["alias.db", "first\nsecond.db", "report (deleted)"])(
    "matches a file mapped without a descriptor by mount device and inode: %j", async (name) => {
      const { data, proc, addProcess, mountinfo } = await procFixture();
      const file = path.join(data, name);
      await writeFile(file, "db");
      const { ino } = await stat(file, { bigint: true });
      await writeFile(mountinfo, "1 0 0:46 / / rw - ext4 /dev/root rw\n");
      const mapped = name === "alias.db" ? "/other/view.db" : file.replaceAll("\n", "\\012");
      await addProcess("123", {}, `7f00-7f10 r--p 00000000 00:2e ${ino}  ${mapped}\n`);
      expect(await findOpenPaths([file], "linux", undefined, proc)).toEqual({ supported: true, openPaths: [file] });
      await writeFile(path.join(proc, "123", "maps"), `7f00-7f10 r--p 00000000 00:2f ${ino}  /unrelated.db\n`);
      expect(await findOpenPaths([file], "linux", undefined, proc)).toEqual({ supported: true, openPaths: [] });
    }
  );

  it("refuses a directory check when mount information is incomplete", async () => {
    const { data, proc, addProcess, mountinfo } = await procFixture();
    await addProcess("123", { cwd: "/" });
    await writeFile(mountinfo, "bad mount record\n");
    expect(await findOpenPaths([data], "linux", undefined, proc)).toEqual({ supported: false, openPaths: [] });
  });

  it("skips missing targets without reading procfs", async () => {
    const { data, root } = await procFixture();
    await expect(findOpenPaths([path.join(data, "missing")], "linux", undefined, path.join(root, "absent")))
      .resolves.toEqual({ supported: true, openPaths: [] });
  });

  it("fails closed when procfs is missing, has no readable descriptors, or returns unexpected errors", async () => {
    const { data, proc, root, addProcess } = await procFixture();
    const file = path.join(data, "state.db");
    await writeFile(file, "db");
    await expect(findOpenPaths([file], "linux", undefined, path.join(root, "absent"))).resolves.toEqual({ supported: false, openPaths: [] });
    await mkdir(path.join(proc, "123"));
    await expect(findOpenPaths([file], "linux", undefined, proc)).resolves.toEqual({ supported: false, openPaths: [] });
    await addProcess("456", {});
    await expect(findOpenPaths([file], "linux", undefined, proc)).resolves.toEqual({ supported: true, openPaths: [] });
    await mkdir(path.join(proc, "789", "maps"), { recursive: true });
    await expect(findOpenPaths([file], "linux", undefined, proc)).resolves.toEqual({ supported: false, openPaths: [] });
  });

  it.skipIf(process.getuid?.() === 0)("skips processes that cannot be inspected", async () => {
    const { data, proc, addProcess } = await procFixture();
    const file = path.join(data, "state.db");
    await writeFile(file, "db");
    await addProcess("123", { "fd/3": file });
    await addProcess("456", { "fd/3": "/unrelated" });
    await chmod(path.join(proc, "456"), 0o000);
    try {
      await expect(findOpenPaths([file], "linux", undefined, proc)).resolves.toEqual({ supported: true, openPaths: [file] });
    } finally { await chmod(path.join(proc, "456"), 0o755); }
  });
});
