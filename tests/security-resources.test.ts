import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rewriteJsonl, validateJsonl } from "../src/conversations/metadata-jsonl.js";
import { readMetadataText } from "../src/conversations/metadata-json.js";
import { createMetadataInventory, rehearseMetadata } from "../src/conversations/metadata-safety.js";
import { getPathSize, getPathSnapshot } from "../src/fs/paths.js";
import * as pathChecks from "../src/fs/paths.js";
import { readOpenCodeSessions } from "../src/conversations/opencode.js";
import { readCodexArtifactIds } from "../src/conversations/codex-artifacts.js";
import { discoverConversations } from "../src/conversations/discover.js";
import { assertCodexConversationsPathsUnchanged, validateCodexArtifactPaths } from "../src/conversations/owned-paths.js";
import { prepareCodexConversationMetadata } from "../src/conversations/codex-metadata.js";
import { prepareGrokDeletion } from "../src/conversations/grok.js";
import type { ConversationRecord } from "../src/conversations/types.js";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(homes.splice(0).map((home) => fixtureTrash(home, { recursive: true, force: true })));
});

async function homeFixture(): Promise<string> {
  const home = await fs.realpath(await fixtureTemp(path.join(tmpdir(), "ai-cleaner-resources-")));
  homes.push(home);
  return home;
}

async function sessionsFixture(count: number, chain: boolean): Promise<string> {
  const home = await homeFixture();
  const root = path.join(home, ".local", "share", "opencode");
  await fs.mkdir(root, { recursive: true });
  const database = new DatabaseSync(path.join(root, "opencode.db"));
  try {
    database.exec("CREATE TABLE session(id TEXT, parent_id TEXT, title TEXT, directory TEXT, time_updated INTEGER); BEGIN");
    const insert = database.prepare("INSERT INTO session VALUES(?,?,?,'/synthetic',1)");
    for (let index = 0; index < count; index++) {
      insert.run(`ses_resource${index}`, chain && index > 0 ? `ses_resource${index - 1}` : null, "synthetic");
    }
    database.exec("COMMIT");
  } finally { database.close(); }
  return home;
}

describe("bounded provider resources", () => {
  it("stops an oversized Codex list before expanding its per-conversation artifact paths", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "history.jsonl"), '{"session_id":"one"}\n{"session_id":"two"}\n');
    const budget = pathChecks.createPathWalkBudget();
    budget.entries = pathChecks.PATH_WALK_LIMITS.entries - 1;
    vi.spyOn(pathChecks, "createPathWalkBudget").mockReturnValueOnce(budget);
    const stat = vi.spyOn(fs, "lstat");
    const result = await discoverConversations(["codex"], { home });
    expect(result.warnings.join(" ")).toMatch(/resource limit/i);
    expect(result.conversations).toEqual([]);
    expect(stat.mock.calls.some(([file]) => String(file).endsWith("/generated_images/one"))).toBe(false);
  });

  it("limits simultaneous Codex artifact checks and preserves result order across batches", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".codex", "visualizations");
    await fs.mkdir(root, { recursive: true });
    const candidates = Array.from({ length: 193 }, (_, index) => {
      const id = `thread-${index}`;
      return { id, candidate: path.join(root, id) };
    });
    const present = [0, 62, 65, 192];
    for (const index of present) await fs.writeFile(candidates[index]!.candidate, "synthetic");
    let active = 0;
    let peak = 0;
    const realpath = fs.realpath.bind(fs);
    vi.spyOn(fs, "realpath").mockImplementation((async (file: string) => {
      peak = Math.max(peak, ++active);
      try { return await realpath(file); }
      finally { active--; }
    }) as typeof fs.realpath);
    const checked = await validateCodexArtifactPaths(candidates, home);
    expect(checked.map((item) => item.status)).toEqual(candidates.map((_, i) => present.includes(i) ? "valid" : "missing"));
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(64);
  });

  it.each(["state", "app"])("reads just the Codex %s list fields when unrelated integers exceed the JS safe range", async (kind) => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    await fs.mkdir(path.join(root, "sqlite"), { recursive: true });
    const file = path.join(root, kind === "state" ? "state_5.sqlite" : "sqlite/codex.db");
    const database = new DatabaseSync(file);
    try {
      database.exec(kind === "state"
        ? `CREATE TABLE threads(id TEXT, rollout_path TEXT, title TEXT, cwd TEXT, updated_at INTEGER, unused INTEGER);
          INSERT INTO threads VALUES('known',NULL,'Title','/workspace',1700000000,9223372036854775807)`
        : `CREATE TABLE local_thread_catalog(thread_id TEXT, host_id TEXT, thread_name TEXT, workspace TEXT, created_at INTEGER, unused INTEGER);
          INSERT INTO local_thread_catalog VALUES('known','local','Title','/workspace',1700000000,9223372036854775807)`);
    } finally { database.close(); }
    const discovered = await discoverConversations(["codex"], { home });
    expect(discovered.warnings).toEqual([]);
    expect(discovered.conversations).toEqual([expect.objectContaining({
      id: "known", title: "Title", workspace: "/workspace", updatedAt: "2023-11-14T22:13:20.000Z", disabledReason: undefined
    })]);
  });

  it("bounds Copilot workspace metadata and keeps malformed files out of the displayed path", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".copilot", "session-state");
    const workspace = async (id: string, bytes: string | Buffer) => {
      const file = path.join(root, id, "workspace.yaml");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, bytes);
      return file;
    };
    const large = await workspace("large", "");
    await fs.truncate(large, 64 * 1024 * 1024 + 1);
    await workspace("broken", Buffer.from([99, 119, 100, 58, 32, 0xff]));
    await workspace("empty", "cwd:\nother: unrelated\n");
    await workspace("good", "  workspace: '/synthetic/測試 1'\r\n");
    const read = vi.spyOn(fs, "readFile");
    const { conversations } = await discoverConversations(["copilot"], { home });
    const items = new Map(conversations.map((item) => [item.id, item]));
    expect(items.size).toBe(4);
    expect(read.mock.calls.some(([file]) => file === large)).toBe(false);
    expect(items.get("large")?.disabledReason).toMatch(/workspace.*resource limit/i);
    expect(items.get("broken")?.disabledReason).toMatch(/invalid UTF-8/i);
    expect(items.get("empty")?.workspace).toBeUndefined();
    expect(items.get("good")?.workspace).toBe("/synthetic/測試 1");
    expect(items.get("good")?.disabledReason).toBeUndefined();
  });

  it.each(["json", "jsonl"])("refuses oversized %s metadata before hashing or staging", async (extension) => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    const file = path.join(root, `index.${extension}`);
    await fs.mkdir(root);
    await fs.writeFile(file, "");
    await fs.truncate(file, 64 * 1024 * 1024 + 1);
    await expect(createMetadataInventory([file], root, home)).rejects.toThrow(/resource limit/i);
    if (extension === "json") await expect(readMetadataText(file)).rejects.toThrow(/resource limit/i);
  });

  it("does not parse a JSON file that grows beyond its initial size", async () => {
    const file = path.join(await homeFixture(), "settings.json");
    await fs.writeFile(file, "{}");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const stat = await handle.stat();
      await fs.appendFile(file, " ");
      vi.spyOn(handle, "stat").mockResolvedValueOnce(stat);
      return handle;
    });
    await expect(readMetadataText(file)).rejects.toThrow(/size changed/);
  });

  it("refuses oversized JSONL before whole-file reads", async () => {
    const file = path.join(await homeFixture(), "history.jsonl");
    await fs.writeFile(file, "");
    await fs.truncate(file, 64 * 1024 * 1024 + 1);
    const read = vi.spyOn(fs, "readFile");
    await expect(validateJsonl(file, "Codex")).rejects.toThrow(/resource limit/i);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ["line length", `{"id":"selected"}\n{"text":"${"x".repeat(1024 * 1024)}"}\n`],
    ["line count", `{"id":"selected"}\n${"\n".repeat(200_000)}`]
  ])("refuses excessive JSONL %s before replacement", async (_label, original) => {
    const file = path.join(await homeFixture(), "history.jsonl");
    await fs.writeFile(file, original);
    const rename = vi.spyOn(fs, "rename");
    const changed = vi.fn();
    await expect(rewriteJsonl(file, "Antigravity", () => false, undefined, changed)).rejects.toThrow(/resource limit/i);
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(rename).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("bounds JSONL bytes actually read even if the initial stat is small", async () => {
    const file = path.join(await homeFixture(), "history.jsonl");
    await fs.writeFile(file, "");
    const content = Buffer.alloc(64 * 1024, " ");
    content.write('{"id":"synthetic"}');
    content[content.length - 1] = 10;
    let reads = 0;
    const close = vi.fn(async () => {});
    vi.spyOn(fs, "open").mockResolvedValue({
      stat: async () => ({ size: 0, isFile: () => true }),
      read: async (buffer: Buffer) => {
        reads++;
        content.copy(buffer);
        return { bytesRead: content.length, buffer };
      },
      close
    } as unknown as Awaited<ReturnType<typeof fs.open>>);
    await expect(validateJsonl(file, "Codex")).rejects.toThrow(/resource limit/i);
    expect(reads).toBe(1025);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("preserves valid multibyte JSONL rows across incremental read boundaries", async () => {
    const file = path.join(await homeFixture(), "history.jsonl");
    const retained = JSON.stringify({ id: "retained", text: "台灣".repeat(30_000) });
    await fs.writeFile(file, `{"id":"selected"}\r\n${retained}`);
    await rewriteJsonl(file, "Codex", (row) => row.id !== "selected");
    expect(await fs.readFile(file, "utf8")).toBe(`${retained}\n`);
  });

  it("refuses excessive directory depth in size and snapshot modes", async () => {
    const home = await homeFixture();
    await fs.mkdir(path.join(home, ...Array<string>(129).fill("d")), { recursive: true });
    await expect(getPathSize(home)).rejects.toThrow(/resource limit/i);
    await expect(getPathSnapshot(home)).rejects.toThrow(/resource limit/i);
  });

  it("bounds directory enumeration before retaining a complete hostile listing", async () => {
    const home = await homeFixture();
    let yielded = 0;
    vi.spyOn(fs, "opendir").mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        for (let index = 0; index < 200_000; index++) {
          yielded++;
          yield { name: `synthetic-${index}` };
        }
      }
    } as Awaited<ReturnType<typeof fs.opendir>>);
    await expect(getPathSnapshot(home)).rejects.toThrow(/resource limit/i);
    expect(yielded).toBeLessThanOrEqual(100_001);
  });

  it("refuses cumulative file bytes without reading sparse file contents", async () => {
    const home = await homeFixture();
    const file = path.join(home, "sparse");
    await fs.writeFile(file, "");
    await fs.truncate(file, 2 ** 40 + 1);
    await expect(getPathSize(home)).rejects.toThrow(/resource limit/i);
    await expect(getPathSnapshot(home)).rejects.toThrow(/resource limit/i);
  });

  // 三次真實磁碟掃描各走訪 129 層目錄，預留 Intel CI 的 I/O 時間。
  it("enforces the same depth boundary in Codex discovery and artifact ownership scans", async () => {
    const home = await homeFixture();
    await fs.mkdir(path.join(home, ".codex", "sessions", ...Array<string>(129).fill("d")), { recursive: true });
    await expect(readCodexArtifactIds(home, [])).rejects.toThrow(/resource limit/i);
    await expect(assertCodexConversationsPathsUnchanged([], home)).rejects.toThrow(/resource limit/i);
    const result = await discoverConversations(["codex"], { home });
    expect(result.conversations).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/resource limit/i);
    // 每層只做固定次數的檢查；逐層重驗祖先時曾在 CI 的 Intel runner 超過 15 秒。
  }, 60_000);

  it("bounds the Codex bulk metadata rollout collection before preparing mutations", async () => {
    const home = await homeFixture();
    await fs.mkdir(path.join(home, ".codex", "sessions", ...Array<string>(129).fill("d")), { recursive: true });
    const trash = vi.fn();
    await expect(prepareCodexConversationMetadata(home, trash)).rejects.toThrow(/resource limit/i);
    expect(trash).not.toHaveBeenCalled();
  });

  it("rejects a rollout that grows after its size is recorded, before accepting a digest", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    const file = path.join(root, "sessions", "rollout.jsonl");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"payload":{"id":"synthetic"}}\n');
    const access = fs.access.bind(fs);
    vi.spyOn(fs, "access").mockImplementationOnce(async (target, mode) => {
      await access(target, mode);
      await fs.appendFile(file, '{}\n');
    });
    await expect(createMetadataInventory([file], root, home, { snapshotJsonl: new Set([file]) }))
      .rejects.toThrow(/size changed during hashing/);
  });

  it.each(["index.json", "state.sqlite", "state.sqlite-wal"])(
    "rejects growth between stat and hashing for %s", async (name) => {
      const home = await homeFixture();
      const root = path.join(home, ".codex");
      const file = path.join(root, name);
      await fs.mkdir(root);
      await fs.writeFile(file, "");
      const access = fs.access.bind(fs);
      vi.spyOn(fs, "access").mockImplementationOnce(async (target, mode) => {
        await access(target, mode);
        await fs.appendFile(file, "changed");
      });
      await expect(createMetadataInventory([file], root, home)).rejects.toThrow(/size changed during hashing/);
    });

  it("refuses a same-size symlink substitution before hashing metadata", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    const file = path.join(root, "index.json");
    const other = path.join(home, "other.json");
    await fs.mkdir(root);
    await fs.writeFile(file, "[]");
    await fs.writeFile(other, "{}");
    const access = fs.access.bind(fs);
    vi.spyOn(fs, "access").mockImplementationOnce(async (target, mode) => {
      await access(target, mode);
      await fs.rename(file, path.join(root, "saved.json"));
      await fs.symlink(other, file);
    });
    await expect(createMetadataInventory([file], root, home)).rejects.toThrow();
  });

  it("does not issue a digest-free inventory for a file that disappeared after stat", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    const file = path.join(root, "index.json");
    await fs.mkdir(root);
    await fs.writeFile(file, "{}");
    const access = fs.access.bind(fs);
    vi.spyOn(fs, "access").mockImplementationOnce(async (target, mode) => {
      await access(target, mode);
      await fs.rename(file, path.join(root, "saved.json"));
    });
    await expect(createMetadataInventory([file], root, home)).rejects.toThrow(/disappeared/);
  });

  it("never stages bytes appended during a private copy", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".codex");
    const file = path.join(root, "index.json");
    await fs.mkdir(root);
    await fs.writeFile(file, "{}");
    const inventory = await createMetadataInventory([file], root, home);
    const open = fs.open.bind(fs);
    let staged = -1;
    vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith("-index.json")) {
        await fs.appendFile(file, " ".repeat(128 * 1024));
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementation(async () => {
          staged = (await handle.stat()).size;
          await close();
        });
      }
      return handle;
    });
    const exercise = vi.fn();
    await expect(rehearseMetadata(inventory, exercise)).rejects.toThrow(/contents changed/);
    expect(exercise).not.toHaveBeenCalled();
    expect(staged).toBeGreaterThanOrEqual(0);
    expect(staged).toBeLessThanOrEqual(2);
  });

  it("bounds Grok deletion tree validation reached directly without discovery", async () => {
    const home = await homeFixture();
    const directory = path.join(home, ".grok", "sessions", "group", "selected");
    await fs.mkdir(path.join(directory, ...Array<string>(129).fill("d")), { recursive: true });
    await fs.writeFile(path.join(directory, "summary.json"), '{"info":{"id":"selected"}}');
    const conversation: ConversationRecord = {
      key: "grok:selected", providerId: "grok", providerName: "Grok Build CLI", id: "selected", title: "synthetic",
      dataPaths: [directory], guardPaths: [], sizeBytes: 0, deleteStrategy: { kind: "indexed" }, warnings: []
    };
    await expect(prepareGrokDeletion(conversation, home)).rejects.toThrow(/resource limit/i);
  });

  it("stops a provider when multiple individually valid conversation trees exceed the cumulative budget", async () => {
    const home = await homeFixture();
    const first = path.join(home, ".grok", "sessions", "group", "first");
    const second = path.join(home, ".grok", "sessions", "group", "second");
    await fs.mkdir(first, { recursive: true });
    await fs.mkdir(second, { recursive: true });
    await fs.writeFile(path.join(first, "summary.json"), '{"info":{"id":"first"},"title":"synthetic first"}');
    await fs.writeFile(path.join(second, "summary.json"), '{"info":{"id":"second"},"title":"synthetic second"}');
    await fs.writeFile(path.join(first, "sparse"), "");
    await fs.writeFile(path.join(second, "sparse"), "");
    await fs.truncate(path.join(first, "sparse"), 600 * 1024 ** 3);
    await fs.truncate(path.join(second, "sparse"), 600 * 1024 ** 3);
    await expect(getPathSize(path.dirname(first), { concurrency: 2 })).rejects.toThrow(/resource limit/i);
    const result = await discoverConversations(["grok"], { home });
    expect(result.conversations).toEqual([]);
    expect(result.warnings.join(" ")).toMatch(/resource limit/i);
  });

  it("retains UUID-only Antigravity discovery while accepting unrelated named-ID history rows", async () => {
    const home = await homeFixture();
    const root = path.join(home, ".gemini", "antigravity-cli");
    const id = "12345678-1234-1234-1234-123456789abc";
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, "history.jsonl"), `{"conversationId":"selected"}\n{"conversationId":"${id}"}\n`);
    const result = await discoverConversations(["antigravity"], { home });
    expect(result.conversations.map((item) => item.id)).toEqual([id]);
    expect(result.conversations[0]?.disabledReason).toBeUndefined();
  });

  it("validates an ordinary long OpenCode chain with linear map work", async () => {
    const home = await sessionsFixture(500, true);
    const original = Map.prototype.get;
    let lookups = 0;
    vi.spyOn(Map.prototype, "get").mockImplementation(function (this: Map<unknown, unknown>, key: unknown) {
      if (typeof key === "string" && key.startsWith("ses_resource")) lookups++;
      return original.call(this, key);
    });
    expect(await readOpenCodeSessions(home)).toHaveLength(500);
    expect(lookups).toBeLessThan(500 * 8);
  });

  it("rejects excessive OpenCode parent depth", async () => {
    await expect(readOpenCodeSessions(await sessionsFixture(1025, true))).rejects.toThrow(/resource limit/i);
  });

  it("rejects excessive OpenCode rows", async () => {
    await expect(readOpenCodeSessions(await sessionsFixture(100_001, false))).rejects.toThrow(/resource limit/i);
  });

  it.each(["duplicate", "cycle"])("retains OpenCode %s rejection", async (kind) => {
    const home = await sessionsFixture(2, true);
    const database = new DatabaseSync(path.join(home, ".local", "share", "opencode", "opencode.db"));
    try {
      database.exec(kind === "duplicate"
        ? "UPDATE session SET id='ses_resource0'"
        : "UPDATE session SET parent_id='ses_resource1' WHERE id='ses_resource0'");
    } finally { database.close(); }
    await expect(readOpenCodeSessions(home)).rejects.toThrow(kind === "duplicate" ? /duplicate IDs/ : /cycle/);
  });
});
