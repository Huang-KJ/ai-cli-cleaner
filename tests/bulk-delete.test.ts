import { fixtureTrash, fixtureTemp } from "./helpers/fixture-trash.js";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getManifests } from "../src/cleaners/manifests.js";
import { prepareClean } from "../src/cleaners/plan.js";
import type { ProviderId } from "../src/cleaners/types.js";
import { scanManifests } from "../src/fs/scan.js";

let home: string;
let moved: string[];
beforeEach(async () => {
  home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "bulk-delete-")));
  moved = [];
  await fs.mkdir(path.join(home, "test-trash"));
});
afterEach(async () => { await fixtureTrash(home, { recursive: true, force: true }); });

async function write(relative: string, text = "synthetic"): Promise<string> {
  const file = path.join(home, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  return file;
}
async function trash(files: string[]): Promise<void> {
  for (const file of files) {
    const destination = path.join(home, "test-trash", `${moved.length}-${path.basename(file)}`);
    await fs.rename(file, destination);
    moved.push(file);
  }
}
const closed = async () => ({ supported: true, openPaths: [] as string[] });
const planFor = (targets: ProviderId[]) => prepareClean(targets, { home, trash, checkOpenPaths: closed });

describe("all-conversation deletion", () => {
  it("clears dated Codex workspaces and Finder metadata while retaining the workspace root", async () => {
    await write("Documents/Codex/2026-10-23/project/output.txt", "synthetic output");
    await write("Documents/Codex/2026-10-24/results.txt", "synthetic results");
    await write("Documents/Codex/.DS_Store", "synthetic Finder metadata");
    const root = path.join(home, "Documents/Codex");
    const result = await (await planFor(["codex"])).execute();

    expect(result.failures).toEqual([]);
    expect(result.deleted).toHaveLength(3);
    expect((await fs.stat(root)).isDirectory()).toBe(true);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("previews and clears dated Codex workspaces without requiring a .codex directory", async () => {
    const current = await write("Documents/Codex/2026-10-15/project/output.txt", "current workspace");
    const leap = await write("Documents/Codex/2024-02-29/results.txt", "leap workspace");
    const old = await write("Documents/Codex/2023-12-31/notes.txt", "old workspace");
    const empty = path.join(home, "Documents/Codex/2000-02-29");
    await fs.mkdir(empty);
    const kept = await write("Documents/Codex/projects/2026-10-15/notes.txt", "nested date");
    const invalid = await write("Documents/Codex/2023-02-29/notes.txt", "invalid date");
    const century = await write("Documents/Codex/1900-02-29/notes.txt", "invalid century leap day");
    const overflow = await write("Documents/Codex/2026-04-31/notes.txt", "invalid day");
    const malformed = await write("Documents/Codex/2026-1-15/notes.txt", "not YYYY-MM-DD");
    const dateFile = await write("Documents/Codex/2026-10-16", "date-shaped file");
    const outside = await write("Documents/2026-10-15/output.txt", "outside Codex");
    const plan = await planFor(["codex"]);

    expect(plan.entries.map((entry) => entry.path).sort()).toEqual([
      empty,
      path.join(home, "Documents/Codex/2023-12-31"),
      path.join(home, "Documents/Codex/2024-02-29"),
      path.join(home, "Documents/Codex/2026-10-15")
    ].sort());
    expect(moved).toEqual([]);
    expect(await fs.readFile(current, "utf8")).toBe("current workspace");
    await expect(fs.stat(path.join(home, ".codex"))).rejects.toMatchObject({ code: "ENOENT" });

    const result = await plan.execute();

    expect(result.failures).toEqual([]);
    await expect(fs.stat(current)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(leap)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(old)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(empty)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(kept, "utf8")).toBe("nested date");
    expect(await fs.readFile(invalid, "utf8")).toBe("invalid date");
    expect(await fs.readFile(century, "utf8")).toBe("invalid century leap day");
    expect(await fs.readFile(overflow, "utf8")).toBe("invalid day");
    expect(await fs.readFile(malformed, "utf8")).toBe("not YYYY-MM-DD");
    expect(await fs.readFile(dateFile, "utf8")).toBe("date-shaped file");
    expect(await fs.readFile(outside, "utf8")).toBe("outside Codex");
    expect((await fs.stat(path.join(home, "Documents/Codex"))).isDirectory()).toBe(true);
    expect((await planFor(["codex"])).entries).toEqual([]);
  });

  it("ignores a missing dated workspace root and refuses a date directory added after empty preview", async () => {
    const plan = await planFor(["codex"]);
    expect(plan.entries).toEqual([]);
    const added = await write("Documents/Codex/2026-10-15/output.txt", "new workspace");

    await expect(plan.execute()).rejects.toThrow(/Cleanup data was added or removed after preview/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(added, "utf8")).toBe("new workspace");
  });

  it("refuses a new date directory after preview before moving any provider", async () => {
    const existing = await write("Documents/Codex/2026-10-14/output.txt", "planned workspace");
    const other = await write(".copilot/session-state/one/events.jsonl", "planned conversation");
    const plan = await planFor(["codex", "copilot"]);
    const added = await write("Documents/Codex/2026-10-15/output.txt", "new workspace");

    await expect(plan.execute()).rejects.toThrow(/Cleanup data was added or removed after preview/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(existing, "utf8")).toBe("planned workspace");
    expect(await fs.readFile(other, "utf8")).toBe("planned conversation");
    expect(await fs.readFile(added, "utf8")).toBe("new workspace");
  });

  it("refuses nested workspace changes after preview before moving any provider", async () => {
    const existing = await write("Documents/Codex/2026-10-15/project/output.txt", "planned workspace");
    const other = await write(".copilot/session-state/one/events.jsonl", "planned conversation");
    const plan = await planFor(["codex", "copilot"]);
    await fs.writeFile(existing, "changed workspace with a different size");

    await expect(plan.execute()).rejects.toThrow(/Path changed/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(existing, "utf8")).toBe("changed workspace with a different size");
    expect(await fs.readFile(other, "utf8")).toBe("planned conversation");
  });

  it("refuses a nested workspace file added after preview before moving any provider", async () => {
    const existing = await write("Documents/Codex/2026-10-15/project/output.txt", "planned workspace");
    const other = await write(".copilot/session-state/one/events.jsonl", "planned conversation");
    const plan = await planFor(["codex", "copilot"]);
    const added = await write("Documents/Codex/2026-10-15/project/new/results.txt", "new nested content");

    await expect(plan.execute()).rejects.toThrow(/Path changed/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(existing, "utf8")).toBe("planned workspace");
    expect(await fs.readFile(added, "utf8")).toBe("new nested content");
    expect(await fs.readFile(other, "utf8")).toBe("planned conversation");
  });

  it.each(["Documents/Codex", "Documents/Codex/2026-10-15"])(
    "refuses %s replaced by a symlink after preview before moving any provider",
    async (relative) => {
      const existing = await write("Documents/Codex/2026-10-15/project/output.txt", "planned workspace");
      const other = await write(".copilot/session-state/one/events.jsonl", "planned conversation");
      const replacement = await write("replacement-workspace/2026-10-15/project/output.txt", "keep replacement");
      const plan = await planFor(["codex", "copilot"]);
      const replaced = path.join(home, relative);
      const held = path.join(home, "held-workspace");
      await fs.rename(replaced, held);
      await fs.symlink(path.join(home, "replacement-workspace"), replaced);

      await expect(plan.execute()).rejects.toThrow(/redirected path|dated symbolic link/);

      expect(moved).toEqual([]);
      expect(await fs.readFile(path.join(held, path.relative(replaced, existing)), "utf8")).toBe("planned workspace");
      expect(await fs.readFile(replacement, "utf8")).toBe("keep replacement");
      expect(await fs.readFile(other, "utf8")).toBe("planned conversation");
    }
  );

  it.each(["Documents", "Documents/Codex"])("refuses a redirected dated workspace root through %s", async (relative) => {
    const kept = await write("held-workspaces/2026-10-15/output.txt", "keep workspace");
    const link = path.join(home, relative);
    await fs.mkdir(path.dirname(link), { recursive: true });
    const target = relative === "Documents" ? home : path.join(home, "held-workspaces");
    await fs.symlink(target, link);

    await expect(planFor(["codex"])).rejects.toThrow(/redirected path/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(kept, "utf8")).toBe("keep workspace");
  });

  it("refuses a date-named symlink without following its contents", async () => {
    const kept = await write("held-workspace/output.txt", "keep workspace");
    await fs.mkdir(path.join(home, "Documents/Codex"), { recursive: true });
    await fs.symlink(path.dirname(kept), path.join(home, "Documents/Codex/2026-10-15"));

    await expect(planFor(["codex"])).rejects.toThrow(/symbolic link|redirected path/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(kept, "utf8")).toBe("keep workspace");
  });

  it("refuses a file in place of the dated workspace root", async () => {
    const file = await write("Documents/Codex", "keep root file");

    await expect(planFor(["codex"])).rejects.toThrow(/directory/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe("keep root file");
  });

  it("refuses an open dated workspace before moving any provider", async () => {
    const file = await write("Documents/Codex/2026-10-15/project/output.txt", "open workspace");
    const other = await write(".copilot/session-state/one/events.jsonl", "planned conversation");
    await expect(prepareClean(["codex", "copilot"], {
      home, trash,
      checkOpenPaths: async (paths) => ({
        supported: true,
        openPaths: paths.includes(path.join(home, "Documents/Codex/2026-10-15")) ? [file] : []
      })
    })).rejects.toThrow(/Open files:/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe("open workspace");
    expect(await fs.readFile(other, "utf8")).toBe("planned conversation");
  });

  it("prepares without moving data, then clears the selected provider and preserves the others and settings", async () => {
    const selected = await write(".copilot/session-state/one/events.jsonl");
    const second = await write(".copilot/session-state/two/events.jsonl");
    const other = await write(".grok/sessions/group/kept/summary.json");
    const config = await write(".copilot/config.json", "keep settings");
    const cache = await write("Library/Caches/copilot/cache", "keep cache");
    const workspace = await write("Documents/Codex/2026-10-15/kept.txt", "keep Codex workspace");
    const plan = await planFor(["copilot"]);
    expect(moved).toEqual([]);
    expect(await fs.readFile(selected, "utf8")).toBe("synthetic");
    const result = await plan.execute();
    expect(result.failures).toEqual([]);
    await expect(fs.stat(selected)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(second)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(other, "utf8")).toBe("synthetic");
    expect(await fs.readFile(config, "utf8")).toBe("keep settings");
    expect(await fs.readFile(cache, "utf8")).toBe("keep cache");
    expect(await fs.readFile(workspace, "utf8")).toBe("keep Codex workspace");
    expect((await planFor(["copilot"])).entries).toEqual([]);
    await expect(plan.execute()).rejects.toThrow(/already been executed/);
  });

  it("keeps Antigravity setup cache changes from blocking the confirmed cleanup", async () => {
    const folder = ".gemini/antigravity-cli/cache";
    const onboarding = await write(`${folder}/onboarding.json`, '{"ready":false}');
    const project = await write(`${folder}/default_project_id.txt`, "project");
    const unrelated = await write(`${folder}/other/data.json`, "unrelated");
    await write(".copilot/session-state/one/events.jsonl");
    const plan = await planFor(["copilot", "antigravity"]);
    const update = await write(`${folder}/new.tmp`, '{"ready":true}');
    await fs.rename(update, onboarding);
    const result = await plan.execute();
    expect(result.failures).toEqual([]);
    expect(moved).toEqual([path.join(home, ".copilot", "session-state")]);
    expect(await fs.readFile(onboarding, "utf8")).toBe('{"ready":true}');
    expect(await fs.readFile(project, "utf8")).toBe("project");
    expect(await fs.readFile(unrelated, "utf8")).toBe("unrelated");
  });

  it("trashes only the two known Antigravity conversation cache files", async () => {
    const folder = ".gemini/antigravity-cli/cache";
    const current = await write(`${folder}/last_conversations.json`, '{"work":"selected"}');
    const legacy = await write(`${folder}/lastConversations.json`, "[]");
    const kept = await write(`${folder}/last_conversations.json.bak`, "keep");
    const plan = await planFor(["antigravity"]);
    await write(`${folder}/onboarding.json`, "{}");
    expect((await plan.execute()).failures).toEqual([]);
    expect(moved.sort()).toEqual([current, legacy].sort());
    expect(await fs.readFile(kept, "utf8")).toBe("keep");
    expect((await planFor(["antigravity"])).entries).toEqual([]);
  });

  it.each(["last_conversations.json", "lastConversations.json"])(
    "stops before any move if Antigravity cache index %s changes after confirmation", async (name) => {
      await write(".copilot/session-state/one/events.jsonl");
      const file = await write(`.gemini/antigravity-cli/cache/${name}`, "{}");
      const plan = await planFor(["copilot", "antigravity"]);
      await fs.writeFile(file, '{"work":"new"}');
      await expect(plan.execute()).rejects.toThrow(`Path changed after scanning; rerun the command: ${file}`);
      expect(moved).toEqual([]);
    });

  it.each(["last_conversations.json", "lastConversations.json"])(
    "refuses a changed Antigravity cache index %s even when its size and mtime are unchanged", async (name) => {
      const other = await write(".copilot/session-state/one/events.jsonl");
      const file = await write(`.gemini/antigravity-cli/cache/${name}`, '{"work":"A"}');
      await fs.utimes(file, 1700000000, 1700000000);
      const before = await fs.stat(file);
      const plan = await planFor(["copilot", "antigravity"]);
      await fs.writeFile(file, '{"work":"B"}');
      await fs.utimes(file, 1700000000, 1700000000);
      const after = await fs.stat(file);
      expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);

      await expect(plan.execute()).rejects.toThrow(`Path changed after scanning; rerun the command: ${file}`);
      expect(moved).toEqual([]);
      expect(await fs.readFile(other, "utf8")).toBe("synthetic");
      expect(await fs.readFile(file, "utf8")).toBe('{"work":"B"}');
    });

  it("refuses to hash oversized Antigravity cache indexes", async () => {
    const file = await write(".gemini/antigravity-cli/cache/last_conversations.json");
    await fs.truncate(file, 64 * 1024 * 1024 + 1);
    await expect(planFor(["antigravity"])).rejects.toThrow(/resource limit exceeded/);
    expect(moved).toEqual([]);
  });

  it("checks Antigravity cache contents again immediately before movement", async () => {
    const file = await write(".gemini/antigravity-cli/cache/last_conversations.json", '{"work":"A"}');
    await fs.utimes(file, 1700000000, 1700000000);
    let checks = 0;
    const plan = await prepareClean(["antigravity"], {
      home, trash,
      checkOpenPaths: async () => {
        // 全部計畫驗證完畢後，於單一群組的開檔檢查時更新索引。
        if (++checks === 3) {
          await fs.writeFile(file, '{"work":"B"}');
          await fs.utimes(file, 1700000000, 1700000000);
        }
        return closed();
      }
    });
    const result = await plan.execute();
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.message).toContain(file);
    expect(moved).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe('{"work":"B"}');
  });

  it.each([
    ["antigravity", ".gemini/antigravity-cli/cache/last_conversations.json"],
    ["antigravity", ".gemini/antigravity-ide/jetbox_summaries_proto.pb"],
    ["claude", ".claude/history.jsonl"],
    ["codex", "Documents/Codex/.DS_Store"],
    ["codex", ".codex/..codex-global-state.json.tmp-123"],
    ["copilot", ".copilot/session-store.db"],
    ["copilot", ".copilot/session-store.db-wal"],
    ["grok", ".grok/active_sessions.json"],
    ["grok", ".grok/active_sessions.lock"],
    ["opencode", ".local/state/opencode/prompt-history.jsonl"]
  ] as const)("rejects a directory in place of the %s file at %s", async (provider, relative) => {
    const child = await write(`${relative}/keep.txt`);
    await expect(planFor([provider])).rejects.toThrow(/regular file/);
    expect(await fs.readFile(child, "utf8")).toBe("synthetic");
    expect(moved).toEqual([]);
  });

  it("rejects a directory replacing a known file after preview before moving another provider", async () => {
    const session = await write(".copilot/session-state/one/events.jsonl");
    const index = await write(".grok/active_sessions.json");
    const plan = await planFor(["copilot", "grok"]);
    await fixtureTrash(index);
    const child = await write(".grok/active_sessions.json/keep.txt");
    await expect(plan.execute()).rejects.toThrow(/regular file/);
    expect(moved).toEqual([]);
    expect(await fs.readFile(session, "utf8")).toBe("synthetic");
    expect(await fs.readFile(child, "utf8")).toBe("synthetic");
  });

  it("checks the type of Codex memory sidecars only when memory cleanup is enabled", async () => {
    const child = await write(".codex/memories_v2_1.sqlite-shm/keep.txt");
    const retained = await scanManifests(getManifests(["codex"]), { home });
    expect(retained.some((entry) => entry.error || entry.exists)).toBe(false);
    const included = await scanManifests(getManifests(["codex"], { includeMemories: true }), { home });
    const sidecar = included.find((entry) => entry.path === path.dirname(child));
    expect(sidecar?.error?.message).toMatch(/regular file/);
    expect(sidecar?.exists).toBe(false);
  });

  it("refuses a redirected Antigravity cache without moving files", async () => {
    const target = await write("unrelated/last_conversations.json", "keep");
    const root = path.join(home, ".gemini", "antigravity-cli");
    await fs.mkdir(root, { recursive: true });
    await fs.symlink(path.dirname(target), path.join(root, "cache"), "dir");
    await expect(planFor(["antigravity"])).rejects.toThrow(/redirected/);
    expect(await fs.readFile(target, "utf8")).toBe("keep");
    expect(moved).toEqual([]);
  });

  it("clears known stores across all five providers while preserving credentials", async () => {
    await write(".codex/sessions/orphan.jsonl", JSON.stringify({ type: "session_meta", payload: { id: "orphan" } }) + "\n");
    await write(".copilot/session-state/orphan/events.jsonl");
    await write(".gemini/antigravity-cli/cache/lastConversations.json", "[]");
    await write(".gemini/antigravity-ide/brain/orphan/artifact.md");
    await write(".local/share/opencode/storage/session/orphan.json");
    await write(".grok/sessions/group/orphan/summary.json");
    const auth = await write(".codex/auth.json", "credentials");
    const workspace = await write("Documents/Codex/2026-10-15/output.txt", "dated workspace");
    const targets: ProviderId[] = ["codex", "copilot", "antigravity", "opencode", "grok"];
    const result = await (await planFor(targets)).execute();
    expect(result.failures).toEqual([]);
    expect(new Set(result.deleted.map((entry) => entry.providerId))).toEqual(new Set(targets));
    expect(await fs.readFile(auth, "utf8")).toBe("credentials");
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    const remaining = await planFor(targets);
    expect(remaining.entries).toEqual([]);
    expect(remaining.operations).toEqual([]);
  });

  it("clears known OpenCode legacy conversation trees while preserving persistent storage", async () => {
    const conversationFiles = [
      "session/project/selected.json", "message/selected/message.json", "part/message/part.json",
      "todo/selected.json", "session_share/selected.json", "session_diff/selected.json"
    ];
    const conversations = await Promise.all(conversationFiles.map((file) =>
      write(`.local/share/opencode/storage/${file}`, "synthetic conversation")));
    const permission = await write(".local/share/opencode/storage/permission/project.json", "permanent permission");
    const project = await write(".local/share/opencode/storage/project/project.json", "permanent project");
    const unknown = await write(".local/share/opencode/storage/custom/value.json", "unclassified data");
    const auth = await write(".local/share/opencode/auth.json", "synthetic credential");

    const result = await (await planFor(["opencode"])).execute();

    expect(result.failures).toEqual([]);
    for (const file of conversations) await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(permission, "utf8")).toBe("permanent permission");
    expect(await fs.readFile(project, "utf8")).toBe("permanent project");
    expect(await fs.readFile(unknown, "utf8")).toBe("unclassified data");
    expect(await fs.readFile(auth, "utf8")).toBe("synthetic credential");
    expect((await planFor(["opencode"])).entries).toEqual([]);
  });

  it("clears Codex local index references while retaining remote references and settings", async () => {
    const state = await write(".codex/state_5.sqlite", "");
    const db = new DatabaseSync(state);
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT); INSERT INTO threads VALUES ('local-id', '/fixture/rollout.jsonl');");
    db.close();
    const global = await write(".codex/.codex-global-state.json", JSON.stringify({
      "pinned-thread-ids": ["local-id", "remote-id"], theme: "dark"
    }));
    const result = await (await planFor(["codex"])).execute();
    expect(result.failures).toEqual([]);
    expect(JSON.parse(await fs.readFile(global, "utf8"))).toEqual({
      "pinned-thread-ids": ["remote-id"], theme: "dark"
    });
    expect(moved.some((file) => file.includes("/.ai-cli-cleaner/recovery/"))).toBe(true);
  });

  it("ignores an unrelated JSONL file named after an old bulk sentinel", async () => {
    const index = await write(".codex/.ai-cli-cleaner-bulk-no-index.jsonl", "unrelated index");
    const rollout = await write(".codex/sessions/selected.jsonl",
      JSON.stringify({ type: "session_meta", payload: { id: "selected" } }) + "\n");
    const global = await write(".codex/.codex-global-state.json", JSON.stringify({
      "pinned-thread-ids": ["selected", "remote"], theme: "dark"
    }));
    const result = await (await planFor(["codex"])).execute();
    expect(result.failures).toEqual([]);
    await expect(fs.stat(rollout)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await fs.readFile(global, "utf8"))).toEqual({
      "pinned-thread-ids": ["remote"], theme: "dark"
    });
    expect(await fs.readFile(index, "utf8")).toBe("unrelated index");
    expect(moved).not.toContain(index);
  });

  it("refuses an unknown database even when its name matches a retired bulk sentinel", async () => {
    const state = await write(".codex/.ai-cli-cleaner-bulk-no-state.sqlite", "unrelated database");
    const rollout = await write(".codex/sessions/selected.jsonl",
      JSON.stringify({ type: "session_meta", payload: { id: "selected" } }) + "\n");
    const global = await write(".codex/.codex-global-state.json", JSON.stringify({
      "pinned-thread-ids": ["selected", "remote"], theme: "dark"
    }));
    await expect(planFor(["codex"])).rejects.toThrow(/Unsupported Codex conversation databases detected/);
    expect(moved).toEqual([]);
    expect(await fs.readFile(state, "utf8")).toBe("unrelated database");
    expect(JSON.parse(await fs.readFile(rollout, "utf8")).payload.id).toBe("selected");
    expect(JSON.parse(await fs.readFile(global, "utf8"))).toEqual({
      "pinned-thread-ids": ["selected", "remote"], theme: "dark"
    });
  });

  it("blocks every write if any target is open or lsof is unavailable", async () => {
    const file = await write(".copilot/session-state/one/events.jsonl");
    for (const check of [{ supported: true, openPaths: [file] }, { supported: false, openPaths: [] }]) {
      const expectedError = check.supported
        ? /Quit the relevant agents completely, or add --force-stop.*Open files:/
        : process.platform === "linux"
          ? /Cannot check open-file status; ensure \/proc is mounted and readable and close the relevant agents/
          : /Cannot check open-file status; ensure lsof is available and close the relevant agents/;
      await expect(prepareClean(["copilot"], { home, trash, checkOpenPaths: async () => check })).rejects.toThrow(expectedError);
    }
    expect(moved).toEqual([]);
    expect(await fs.readFile(file, "utf8")).toBe("synthetic");
  });

  it("rechecks occupancy after confirmation and before moving files", async () => {
    const file = await write(".copilot/session-state/one/events.jsonl");
    const check = vi.fn().mockResolvedValueOnce({ supported: true, openPaths: [] })
      .mockResolvedValue({ supported: true, openPaths: [file] });
    const plan = await prepareClean(["copilot"], { home, trash, checkOpenPaths: check });
    await expect(plan.execute()).rejects.toThrow(/Quit the relevant agents completely, or add --force-stop.*Open files:/);
    expect(moved).toEqual([]);
  });

  it("rejects changes made after the displayed plan before moving any provider", async () => {
    await write(".copilot/session-state/one/events.jsonl");
    const plan = await planFor(["copilot", "grok"]);
    await write(".copilot/session-state/new/events.jsonl");
    await expect(plan.execute()).rejects.toThrow("Path changed");
    expect(moved).toEqual([]);
  });

  it.each([".copilot/session-store.db", ".copilot/command-history-state.json"])(
    "refuses a previously missing %s before moving any planned data",
    async (relative) => {
      const existing = await write(".copilot/session-state/one/events.jsonl", "planned data");
      const plan = await planFor(["copilot"]);
      const added = await write(relative, "new data");

      await expect(plan.execute()).rejects.toThrow(/Cleanup data was added or removed after preview/);

      expect(moved).toEqual([]);
      expect(await fs.readFile(existing, "utf8")).toBe("planned data");
      expect(await fs.readFile(added, "utf8")).toBe("new data");
    }
  );

  it("refuses new data when the original plan was empty", async () => {
    const plan = await planFor(["copilot"]);
    expect(plan.entries).toEqual([]);
    const added = await write(".copilot/session-state/new/events.jsonl", "new data");

    await expect(plan.execute()).rejects.toThrow(/Cleanup data was added or removed after preview/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(added, "utf8")).toBe("new data");
  });

  it("refuses a disappeared planned path before moving another provider", async () => {
    const existing = await write(".copilot/session-state/one/events.jsonl", "keep planned data");
    const missing = await write(".grok/active_sessions.json", "disappearing data");
    const plan = await planFor(["copilot", "grok"]);
    await fs.rename(missing, path.join(home, "held-index.json"));

    await expect(plan.execute()).rejects.toThrow(/Cleanup data was added or removed after preview/);

    expect(moved).toEqual([]);
    expect(await fs.readFile(existing, "utf8")).toBe("keep planned data");
  });

  it("does not silently report success for unknown Codex database versions", async () => {
    await write(".codex/state_6.sqlite");
    await expect(planFor(["codex"])).rejects.toThrow(/Unsupported Codex conversation databases detected/);
    expect(moved).toEqual([]);
  });

  it("blocks a new unknown database created while the confirmation is displayed", async () => {
    await write(".codex/history.jsonl", '{"session_id":"old","text":"old"}\n');
    const plan = await planFor(["codex"]);
    await write(".codex/state_6.sqlite");
    await expect(plan.execute()).rejects.toThrow(/Unsupported Codex conversation databases detected/);
    expect(moved).toEqual([]);
  });

  it("refuses unsafe scan paths before making a partial deletion", async () => {
    await write(".grok/config.toml", "keep");
    await fs.symlink(path.join(home, ".grok"), path.join(home, ".grok", "sessions"));
    await expect(planFor(["grok"])).rejects.toThrow("redirected path");
    expect(moved).toEqual([]);
  });

  it("refuses an in-home provider symlink that redirects deletion into another provider", async () => {
    const kept = await write(".codex/sessions/keep.jsonl", "keep");
    await fs.symlink(path.join(home, ".codex"), path.join(home, ".grok"));
    await expect(planFor(["grok"])).rejects.toThrow("redirected path");
    expect(await fs.readFile(kept, "utf8")).toBe("keep");
    expect(moved).toEqual([]);
  });

  it("reports a no-op Trash helper as a failure", async () => {
    await write(".copilot/session-state/one/events.jsonl");
    const noOp = vi.fn(async () => undefined);
    const plan = await prepareClean(["copilot"], { home, trash: noOp, checkOpenPaths: closed });
    const result = await plan.execute();
    expect(result.deleted).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.message).toContain("Original path still exists after the Trash operation");
  });
});
