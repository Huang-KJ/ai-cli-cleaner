import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareClean } from "../src/cleaners/plan.js";
import { deleteConversations } from "../src/conversations/delete.js";
import { discoverConversations } from "../src/conversations/discover.js";
import { snapshotClaimIdentity } from "../src/fs/claims.js";
import * as systemTrash from "../src/fs/trash.js";
import { inspectOperation, withOperation } from "../src/recovery/operations.js";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

let home: string;
const closed = async () => ({ supported: true, openPaths: [] as string[] });
const refusal = /same filesystem/i;

beforeEach(async () => {
  home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "cleaner-volume-")));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fixtureTrash(home, { recursive: true });
});

async function write(relative: string, data: string) {
  const file = path.join(home, relative);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, data, { mode: 0o600 });
  return file;
}

// 一般 CI 不需掛載權限。只替換指定路徑的裝置編號，其他檔案操作仍在實體測試目錄進行。
function otherDevice(...files: string[]) {
  const lstat = fs.lstat.bind(fs);
  return vi.spyOn(fs, "lstat").mockImplementation((async (file: string) => {
    const info = await lstat(file);
    if (files.some((root) => file === root || file.startsWith(root + path.sep))) info.dev++;
    return info;
  }) as typeof fs.lstat);
}

async function recoveryRoot() {
  const root = path.join(home, ".ai-cli-cleaner", "recovery");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  return root;
}

describe("cleanup on multiple filesystems", () => {
  it("uses a nested TMPDIR for private copies and the operation home for original data", async () => {
    const temporary = path.join(home, "scratch");
    const copy = await write("scratch/ai-cleaner-recovery-copy-test/file", "temporary");
    const original = await write("scratch/source", "original");
    const { discardTemporary } = await vi.importActual<typeof import("../src/fs/temporary.js")>("../src/fs/temporary.js");
    const move = systemTrash.moveToSystemTrash;
    const run = async (_helper: string, paths: string[]) => {
      for (const file of paths) await fixtureTrash(file);
    };
    vi.spyOn(systemTrash, "moveToSystemTrash").mockImplementation((paths, expected, options) =>
      move(paths, expected, { ...options, run }));
    vi.stubEnv("TMPDIR", temporary);
    let id = "";
    await withOperation({ home, kind: "clean", target: ["grok"], onStarted: (value) => { id = value; } }, async () => {
      await discardTemporary([path.dirname(copy)]);
      await move([original], new Map([[original, snapshotClaimIdentity(original)]]), { run });
    });
    const report = await inspectOperation(id, home);
    expect(report.claims.map((claim) => claim.state)).toEqual(["trashed", "trashed"]);
    expect(report.claims.map((claim) => path.dirname(claim.directory))).toEqual(
      [temporary, home].map((root) => path.join(root, ".ai-cli-cleaner", "recovery")));
    vi.unstubAllEnvs();
    expect((await inspectOperation(id, home)).claims.map((claim) => claim.status)).toEqual(["pending", "recorded"]);
  });

  it("refuses the whole preview before moving the first local file or creating recovery storage", async () => {
    const earlier = await write(".gemini/antigravity-cli/history.jsonl", "{}\n");
    const later = await write(".gemini/antigravity-cli/annotations/item", "kept");
    otherDevice(path.dirname(later));
    const trash = vi.fn();
    await expect(prepareClean(["antigravity"], { home, trash, checkOpenPaths: closed })).rejects.toThrow(refusal);
    expect(trash).not.toHaveBeenCalled();
    expect(await fs.readFile(earlier, "utf8")).toBe("{}\n");
    expect(await fs.readFile(later, "utf8")).toBe("kept");
    await expect(fs.lstat(path.join(home, ".ai-cli-cleaner"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("checks the actual recovery filesystem again after preview", async () => {
    const file = await write(".grok/sessions/group/s/summary.json", "{}");
    const recovery = await recoveryRoot();
    const trash = vi.fn();
    const plan = await prepareClean(["grok"], { home, trash, checkOpenPaths: closed });
    otherDevice(recovery);
    await expect(plan.execute()).rejects.toThrow(refusal);
    expect(trash).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toBe("{}");
    expect(await fs.readdir(recovery)).toEqual([]);
  });

  it("does not move an entire directory with a separate filesystem mounted below it", async () => {
    const file = await write(".grok/sessions/group/s/summary.json", '{"info":{"id":"s"}}');
    const mounted = path.join(home, ".grok", "sessions", "group");
    const trash = vi.fn();
    const plan = await prepareClean(["grok"], { home, trash, checkOpenPaths: closed });
    otherDevice(mounted);
    await expect(prepareClean(["grok"], { home, trash, checkOpenPaths: closed })).rejects.toThrow(/mounted filesystem/i);
    await expect(plan.execute()).rejects.toThrow(/mounted filesystem/i);
    expect(trash).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toBe('{"info":{"id":"s"}}');
  });

  it("ignores unrelated mounts and refuses an index-only selection on a different volume", async () => {
    const file = await write(".codex/session_index.jsonl", '{"id":"s","thread_name":"fixture"}\n');
    const recovery = await recoveryRoot();
    const ignored = await write(".codex/memories/retained.txt", "retained");
    const mount = otherDevice(path.dirname(ignored));
    const found = await discoverConversations(["codex"], { home });
    expect(found.conversations).toHaveLength(1);
    const options = { home, trash: vi.fn(), checkOpenPaths: closed, dryRun: true };
    expect((await deleteConversations(found.conversations, options)).previewed).toHaveLength(1);
    mount.mockRestore();
    otherDevice(recovery);
    const result = await deleteConversations(found.conversations, options);
    expect(result.failures[0]?.error.message).toMatch(refusal);
    expect(result.previewed).toEqual([]);
    expect(options.trash).not.toHaveBeenCalled();
    expect(await fs.readFile(file, "utf8")).toContain("fixture");
  });

  it("accepts a separate provider volume if recovery is there too", async () => {
    const file = await write(".grok/sessions/group/s/summary.json", "{}");
    const sessions = path.join(home, ".grok", "sessions");
    const recovery = await recoveryRoot();
    otherDevice(sessions, recovery);
    const plan = await prepareClean(["grok"], { home, trash: vi.fn(), checkOpenPaths: closed });
    expect(plan.entries.map((entry) => entry.path)).toEqual([sessions]);
    expect(await fs.readFile(file, "utf8")).toBe("{}");
  });

  it("ignores unchanged retained databases but refuses a cross-volume index rewrite", async () => {
    const file = await write(".local/share/opencode/opencode.db", "");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE credential(id TEXT); INSERT INTO credential VALUES('synthetic');" +
      "CREATE TABLE session(id TEXT PRIMARY KEY); CREATE TABLE message(id TEXT,session_id TEXT);" +
      "CREATE TABLE part(id TEXT,session_id TEXT,message_id TEXT)");
    db.close();
    const recovery = await recoveryRoot();
    otherDevice(recovery);
    const prepare = () => prepareClean(["opencode"], { home, trash: vi.fn(), checkOpenPaths: closed });
    await expect(prepare()).resolves.toMatchObject({ entries: [], operations: [] });
    const populated = new DatabaseSync(file);
    populated.exec("INSERT INTO session VALUES ('s')");
    populated.close();
    const original = await fs.readFile(file);
    await expect(prepare()).rejects.toThrow(refusal);
    expect((await fs.readFile(file)).equals(original)).toBe(true);
    expect(await fs.readdir(recovery)).toEqual([]);
  });

  it.each(["codex", "copilot", "grok", "antigravity"] as const)(
    "refuses unreachable recovery storage for a selected %s conversation", async (agent) => {
      const file = agent === "codex" ? await write(".codex/sessions/s.jsonl", '{"payload":{"id":"s"}}\n')
        : agent === "copilot" ? await write(".copilot/session-state/s/events.jsonl", "{}\n")
        : agent === "grok" ? await write(".grok/sessions/group/s/summary.json", '{"info":{"id":"s"}}')
        : await write(".gemini/antigravity-cli/conversations/11111111-1111-4111-8111-111111111111.pb", "fixture");
      const recovery = await recoveryRoot();
      otherDevice(recovery);
      const found = await discoverConversations([agent], { home });
      expect(found.conversations).toHaveLength(1);
      expect(found.conversations[0]?.disabledReason).toBeUndefined();
      const trash = vi.fn();
      const before = await fs.readFile(file);
      for (const dryRun of [true, false]) {
        const result = await deleteConversations(found.conversations, { home, dryRun, trash, checkOpenPaths: closed });
        expect(result.failures[0]?.error.message).toMatch(refusal);
        expect(result.previewed).toEqual([]);
        expect(result.deleted).toEqual([]);
        expect(trash).not.toHaveBeenCalled();
        expect(await fs.readFile(file)).toEqual(before);
      }
    });
});
