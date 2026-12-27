import { createHash, randomUUID } from "node:crypto";
import { promises as fs, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { inspectOperation, listOperations, recordMetadata, withOperation, wrapOperationTrash } from "../src/recovery/operations.js";
import { writePrivateSnapshot } from "../src/recovery/storage.js";
import { createMetadataPlan } from "../src/conversations/metadata-plan.js";
import { assertMetadataInventoryUnchanged, atomicRewrite, createMetadataInventory, createRecoveryBackup } from "../src/conversations/metadata-safety.js";
import { snapshotClaimIdentity } from "../src/fs/claims.js";
import * as systemTrash from "../src/fs/trash.js";

const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await fixtureTrash(home, { force: true, recursive: true });
});
async function fixture(): Promise<string> {
  const home = await fixtureTemp(path.join(tmpdir(), "ai-cleaner-journal-"));
  homes.push(home);
  return home;
}
const operation = (home: string) => ({ home, kind: "conversations" as const, target: ["codex"] });

// 若搬移未先持久保存意圖、錯誤被寫成成功或備份驗證放寬，這些案例會失敗。
describe("durable operation journal", () => {
  it("allows the six existing providers while rejecting inherited properties and unknown names", async () => {
    const home = await fixture();
    const target = ["codex", "copilot", "antigravity", "opencode", "grok", "claude"];
    await withOperation({ ...operation(home), target }, async () => {});
    const run = vi.fn(async () => {});
    for (const id of ["constructor", "__proto__", "toString", "new-agent"]) {
      await expect(withOperation({ ...operation(home), target: [id] }, run)).rejects.toThrow("Unsupported operation target");
    }
    expect(run).not.toHaveBeenCalled();
    const list = await listOperations(home);
    expect(list).toHaveLength(1);
    expect(list[0]?.target).toEqual(target);
  });

  it("reports each concurrent operation's own readable journal before execution", async () => {
    const home = await fixture();
    const ids = new Set<string>();
    const start = (kind: "clean" | "conversations") => {
      const onStarted = vi.fn((id: string) => { ids.add(id); });
      return withOperation({ ...operation(home), kind, onStarted }, async () => {
        expect(onStarted).toHaveBeenCalledOnce();
        const id = onStarted.mock.calls[0]![0];
        const { operation: current } = await inspectOperation(id, home);
        expect(current).toMatchObject({ id, kind, status: "incomplete", phase: "started" });
        return id;
      });
    };
    const results = await Promise.all([start("clean"), start("conversations")]);
    expect(ids.size).toBe(2);
    expect(ids).toEqual(new Set(results));
    expect((await listOperations(home)).every((entry) => entry.status === "succeeded")).toBe(true);
  });

  it("stops before execution when reporting the operation ID fails", async () => {
    const home = await fixture();
    const execute = vi.fn(async () => undefined);
    const onStarted = () => { throw new Error("Output unavailable."); };
    await expect(withOperation({ ...operation(home), onStarted }, execute)).rejects.toThrow("Output unavailable.");
    expect(execute).not.toHaveBeenCalled();
    expect((await listOperations(home))[0]?.status).toBe("failed");
  });

  it.each(["source", "backup", "journal"])("rejects a %s replaced under an open descriptor during verification", async (kind) => {
    const home = await fixture();
    const root = path.join(home, ".codex");
    const original = path.join(root, "index.json");
    await fs.mkdir(root);
    await fs.writeFile(original, "{}", { mode: 0o600 });
    const inventory = await createMetadataInventory([original], root, home);
    await withOperation(operation(home), () => createRecoveryBackup(home, inventory, [original], "codex", ["selected"]));
    const [summary] = await listOperations(home);
    const inspection = await inspectOperation(summary!.id, home);
    const file = kind === "backup" ? inspection.backups[0]!.files[0]!.backupPath
      : kind === "journal" ? path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json") : original;
    const bytes = await fs.readFile(file);
    const incoming = path.join(home, "incoming");
    await fs.writeFile(incoming, kind === "journal" ? Buffer.alloc(bytes.length, 32) : "[]", { mode: 0o600 });
    let replaced = false;
    const swap = () => {
      if (replaced) return;
      renameSync(file, path.join(home, "saved"));
      renameSync(incoming, file);
      replaced = true;
    };
    const open = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (args[0] === file) {
        const stream = handle.createReadStream.bind(handle);
        vi.spyOn(handle, "createReadStream").mockImplementation((options) => { swap(); return stream(options); });
        if (kind === "journal") {
          const read = handle.read.bind(handle) as (...args: unknown[]) => ReturnType<typeof handle.read>;
          Object.assign(handle, { read: (...args: unknown[]) => { swap(); return read(...args); } });
        }
      }
      return handle;
    });
    try {
      const verify = kind === "source" ? assertMetadataInventoryUnchanged(inventory) : inspectOperation(summary!.id, home);
      await expect(verify).rejects.toThrow(/changed|does not match/i);
      expect(replaced).toBe(true);
      expect(await fs.readFile(path.join(home, "saved"))).toEqual(bytes);
    } finally { spy.mockRestore(); }
  });

  it.each(["kind", "status", "metadata stage", "duplicate status", "invalid JSON"])(
    "rejects ambiguous or damaged %s without echoing private record contents", async (issue) => {
      const home = await fixture();
      await withOperation(operation(home), async () => undefined);
      const [summary] = await listOperations(home);
      const file = path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json");
      const value = JSON.parse(await fs.readFile(file, "utf8"));
      if (issue === "metadata stage") value.metadata.push({ providerId: "codex", paths: [], stage: ["preparing"] });
      if (issue === "kind" || issue === "status") value[issue] = [value[issue]];
      const text = issue === "invalid JSON" ? '{"phase":PRIVATE_MARKER}'
        : issue === "duplicate status" ? '{"stat\\u0075s":"partial",' + JSON.stringify(value).slice(1) : JSON.stringify(value);
      await fs.writeFile(file, text);
      for (const read of [() => listOperations(home), () => inspectOperation(summary!.id, home)]) {
        const result = await read().catch((error: unknown) => error);
        expect(result).toBeInstanceOf(Error);
        expect((result as Error).message).not.toContain("PRIVATE");
      }
      expect(await fs.readFile(file, "utf8")).toBe(text);
    });

  it("keeps each backup when consecutive selections update the same index", async () => {
    const home = await fixture();
    const root = path.join(home, ".codex");
    const file = path.join(root, "index.json");
    await fs.mkdir(root);
    await fs.writeFile(file, '["one","two"]');
    const trash = wrapOperationTrash(async ([directory]) => { await fixtureTrash(directory!); });
    await withOperation(operation(home), async () => {
      for (const [id, text] of [["one", '["two"]'], ["two", "[]"]] as const) {
        const inventory = await createMetadataInventory([file], root, home);
        const plan = createMetadataPlan({
          home, inventory, changedPaths: [file], providerId: "codex", conversationIds: [id],
          write: async (_mark, copies, mapped) => atomicRewrite(copies.get(file)!, text, mapped)
        });
        await plan.execute(trash);
      }
    });
    const [summary] = await listOperations(home);
    const inspected = await inspectOperation(summary!.id, home);
    expect(inspected.operation.metadata.map((item) => item.stage)).toEqual(["released", "released"]);
    expect(new Set(inspected.operation.metadata.map((item) => item.manifestSha256)).size).toBe(2);
    expect(inspected.backups.map((backup) => backup.recoveryPath)).toEqual(inspected.operation.movedPaths);
    expect(inspected.backups.map((backup) => backup.status)).toEqual(["missing", "missing"]);
    expect(await fs.readFile(file, "utf8")).toBe("[]");
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "does not trust an interrupted backup (manifest=%s, stale v1 digest=%s)", async (present, stale) => {
    const home = await fixture();
    const file = path.join(home, ".codex", "index.json");
    const directory = path.join(home, ".ai-cli-cleaner", "recovery", randomUUID());
    const progress = { providerId: "codex", paths: [file] };
    await withOperation(operation(home), async () => {
      await recordMetadata({ ...progress, stage: "planned" });
      await recordMetadata({ ...progress, stage: "preparing", recoveryPath: directory,
        manifestSha256: stale ? "a".repeat(64) : undefined });
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      if (present) await fs.writeFile(path.join(directory, "manifest.json"), '{"unfinished":', { mode: 0o600 });
    });
    const [summary] = await listOperations(home);
    expect(summary!.status).toBe("failed");
    const inspected = await inspectOperation(summary!.id, home);
    expect(inspected.backups).toEqual([expect.objectContaining({ recoveryPath: directory, status: "incomplete", files: [] })]);
    expect(inspected.operation.metadata[0]?.manifestSha256).toBe(stale ? "a".repeat(64) : undefined);
  });

  it("halts further movements when a temporary database copy cannot be discarded", async () => {
    const home = await fixture();
    const copy = path.join(home, "temp-copy");
    const source = path.join(home, "original");
    await fs.writeFile(copy, "private");
    await fs.writeFile(source, "unchanged");
    const { discardTemporary } = await vi.importActual<typeof import("../src/fs/temporary.js")>("../src/fs/temporary.js");
    const failed = vi.spyOn(systemTrash, "moveToSystemTrash").mockRejectedValueOnce(new Error("temporary move failed"));
    try {
      await withOperation(operation(home), async () => {
        await expect(discardTemporary([copy])).rejects.toThrow("temporary move failed");
        await expect(wrapOperationTrash(async () => { await fixtureTrash(source); })([source]))
          .rejects.toThrow(/further changes stopped/);
      });
      expect(await fs.readFile(source, "utf8")).toBe("unchanged");
      expect((await listOperations(home))[0]?.status).toBe("failed");
    } finally { failed.mockRestore(); }
  });

  it("records uncertainty when a different file reappears after a successful move", async () => {
    const home = await fixture();
    const source = path.join(home, "original");
    await fs.writeFile(source, "original bytes");
    const expected = new Map([[source, snapshotClaimIdentity(source)]]);
    await withOperation(operation(home), async () => {
      await expect(wrapOperationTrash(async () => {
        await fs.rename(source, path.join(home, "moved"));
        await fs.writeFile(source, "new bytes");
      })([source], expected)).rejects.toThrow(/could not be confirmed/);
    });
    const [summary] = await listOperations(home);
    const inspected = await inspectOperation(summary!.id, home);
    expect(inspected.operation).toMatchObject({
      status: "partial", movedPaths: [], remainingPaths: [source], uncertainPaths: [source]
    });
    expect(await fs.readFile(source, "utf8")).toBe("new bytes");
    expect(await fs.readFile(path.join(home, "moved"), "utf8")).toBe("original bytes");
  });

  it("records Claude cleanup and retains its recovery inspection", async () => {
    const home = await fixture();
    const file = path.join(home, "history.jsonl");
    await fs.writeFile(file, "synthetic Claude history");
    await withOperation({ home, kind: "clean", target: ["claude"] }, async () => {
      await wrapOperationTrash(async (paths) => {
        await fs.rename(paths[0]!, path.join(home, "trash-result"));
      })([file]);
    });
    const [summary] = await listOperations(home);
    expect(summary!.target).toEqual(["claude"]);
    expect(summary!.status).toBe("succeeded");
    const inspected = await inspectOperation(summary!.id, home);
    expect(inspected.operation.movedPaths).toEqual([file]);
  });

  it("persists private intent before a helper and records observed movement", async () => {
    const home = await fixture();
    const file = path.join(home, "conversation.jsonl");
    await fs.writeFile(file, "private transcript");
    await withOperation(operation(home), async () => {
      await wrapOperationTrash(async (paths) => {
        const [summary] = await listOperations(home);
        expect(summary!.status).toBe("incomplete");
        const inspected = await inspectOperation(summary!.id, home);
        expect(inspected.operation.plannedPaths).toEqual([file]);
        expect(inspected.operation.phase).toBe("trash-intent");
        await fs.rename(paths[0]!, path.join(home, "trash-result"));
      })([file]);
    });
    const [summary] = await listOperations(home);
    expect(Object.keys(summary!).sort()).toEqual(["id", "kind", "startedAt", "status", "target"].sort());
    const inspected = await inspectOperation(summary!.id, home);
    expect(inspected.operation.status).toBe("succeeded");
    expect(inspected.operation.movedPaths).toEqual([file]);
    expect(inspected.operation.uncertainPaths).toEqual([]);
    expect((await fs.stat(path.join(home, ".ai-cli-cleaner", "operations"))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json"))).mode & 0o777).toBe(0o600);
  });

  it("keeps existing journals listable after the first staged snapshot sync fails", async () => {
    const home = await fixture();
    await withOperation(operation(home), async () => undefined);
    const before = await listOperations(home);
    const open = fs.open.bind(fs);
    let injected = false;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (!injected && String(file).includes("/.operation-") && String(file).endsWith(".tmp")) {
        injected = true;
        vi.spyOn(handle, "sync").mockRejectedValueOnce(new Error("initial snapshot sync failed"));
      }
      return handle;
    });
    let executed = false;
    const onStarted = vi.fn();
    try {
      await expect(withOperation({ ...operation(home), onStarted }, async () => { executed = true; }))
        .rejects.toThrow(/operation journal could not be saved safely/i);
      expect(injected).toBe(true);
      expect(executed).toBe(false);
      expect(onStarted).not.toHaveBeenCalled();
      expect(await fs.readdir(path.join(home, ".ai-cli-cleaner", "operations")))
        .toEqual(before.map((entry) => entry.id));
      const state = path.join(home, ".ai-cli-cleaner");
      const stages = (await fs.readdir(state)).filter((name) => name.startsWith(".operation-"));
      expect(stages).toHaveLength(1);
      const stagedFiles = await fs.readdir(path.join(state, stages[0]!));
      expect(stagedFiles).toHaveLength(1);
      expect(stagedFiles[0]).toMatch(/^[0-9a-f-]+\.tmp$/);
      expect(await listOperations(home)).toEqual(before);
    } finally { spy.mockRestore(); }
  });

  it("refuses an oversized snapshot without replacing the readable journal", async () => {
    const home = await fixture();
    await withOperation(operation(home), async () => undefined);
    const [summary] = await listOperations(home);
    const directory = path.join(home, ".ai-cli-cleaner", "operations", summary!.id);
    const file = path.join(directory, "operation.json");
    const before = await fs.readFile(file);
    const open = vi.spyOn(fs, "open");
    try {
      await expect(writePrivateSnapshot(home, file, { content: "x".repeat(32 * 1024 * 1024) }))
        .rejects.toThrow("Recovery record exceeds the size limit.");
      expect(open).not.toHaveBeenCalled();
      expect(await fs.readFile(file)).toEqual(before);
      expect(await fs.readdir(directory)).toEqual(["operation.json"]);
      expect((await listOperations(home))[0]).toEqual(summary);
    } finally { open.mockRestore(); }
  });

  it("keeps a partial helper failure uncertain even if the caller catches it", async () => {
    const home = await fixture();
    const first = path.join(home, "first.jsonl");
    const second = path.join(home, "second.jsonl");
    await fs.writeFile(first, "one");
    await fs.writeFile(second, "two");
    await withOperation(operation(home), async () => {
      await wrapOperationTrash(async () => {
        await fs.rename(first, path.join(home, "trash-result"));
        throw new Error("helper interrupted");
      })([first, second]).catch(() => undefined);
    });
    const [summary] = await listOperations(home);
    const inspected = await inspectOperation(summary!.id, home);
    expect(summary!.status).toBe("partial");
    expect(inspected.operation.movedPaths).toEqual([first]);
    expect(inspected.operation.uncertainPaths).toContain(first);
    expect(inspected.operation.remainingPaths).toEqual([second]);
  });

  it("fails closed when a journal path is replaced before the first helper", async () => {
    const home = await fixture();
    const outside = path.join(home, "outside");
    await fs.mkdir(outside);
    let invoked = false;
    await fs.writeFile(path.join(home, "source"), "source");
    await expect(withOperation(operation(home), async () => {
      const [summary] = await listOperations(home);
      const directory = path.join(home, ".ai-cli-cleaner", "operations", summary!.id);
      await fs.rename(directory, `${directory}-original`);
      await fs.symlink(outside, directory);
      await wrapOperationTrash(async () => { invoked = true; })([path.join(home, "source")]);
    })).rejects.toThrow();
    expect(invoked).toBe(false);
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("preserves incomplete intent after a durable write fails and prevents further helpers", async () => {
    const home = await fixture();
    const first = path.join(home, "first.jsonl");
    const second = path.join(home, "second.jsonl");
    await fs.writeFile(first, "one");
    await fs.writeFile(second, "two");
    let invoked = 0;
    const rename = fs.rename.bind(fs);
    let failing = false;
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (source, destination) => {
      if (failing && String(destination).endsWith("/operation.json")) throw new Error("disk unavailable");
      return rename(source, destination);
    });
    try {
      await expect(withOperation(operation(home), async () => {
        const trash = wrapOperationTrash(async (paths) => {
          invoked += 1;
          await rename(paths[0]!, path.join(home, "trash-result"));
          failing = true;
        });
        await trash([first]).catch(() => undefined);
        await trash([second]).catch(() => undefined);
      })).rejects.toThrow(/The operation journal could not be saved safely; further changes stopped/);
      expect(invoked).toBe(1);
      const [summary] = await listOperations(home);
      const inspected = await inspectOperation(summary!.id, home);
      expect(summary!.status).toBe("incomplete");
      expect(inspected.operation.phase).toBe("trash-intent");
      expect(inspected.operation.uncertainPaths).toEqual([first]);
      expect(await fs.readFile(second, "utf8")).toBe("two");
    } finally { spy.mockRestore(); }
  });

  it("prevents later destructive helpers after a partially failed helper", async () => {
    const home = await fixture();
    const first = path.join(home, "first.jsonl");
    const second = path.join(home, "second.jsonl");
    await fs.writeFile(first, "one");
    await fs.writeFile(second, "two");
    let invoked = 0;
    await withOperation(operation(home), async () => {
      const trash = wrapOperationTrash(async (paths) => {
        invoked += 1;
        await fs.rename(paths[0]!, path.join(home, "trash-result"));
        throw new Error("helper interrupted");
      });
      await trash([first]).catch(() => undefined);
      await expect(trash([second])).rejects.toThrow(/Trash operation failed or could not be confirmed/);
    });
    expect(invoked).toBe(1);
    expect(await fs.readFile(second, "utf8")).toBe("two");
  });

  it("stores metadata backup and an interrupted multi-file write as possibly partial", async () => {
    const home = await fixture();
    const root = path.join(home, ".codex");
    await fs.mkdir(root);
    const first = path.join(root, "first.json");
    const second = path.join(root, "second.json");
    await fs.writeFile(first, "{}");
    await fs.writeFile(second, "{}");
    const inventory = await createMetadataInventory([first, second], root, home);
    await expect(withOperation(operation(home), async () => {
      const plan = createMetadataPlan({ home, inventory, changedPaths: [first, second], providerId: "codex", conversationIds: ["private-id"],
        write: async (changed, copies, mapped) => {
          changed();
          await atomicRewrite(copies.get(first)!, '{"changed":true}', mapped);
          throw new Error("second database failed");
        }
      });
      await plan.execute(wrapOperationTrash(async () => undefined));
    })).rejects.toThrow("second database failed");
    const [summary] = await listOperations(home);
    const inspected = await inspectOperation(summary!.id, home);
    expect(summary!.status).toBe("partial");
    expect(inspected.operation.metadata[0]!.stage).toBe("possibly-partial");
    expect(inspected.backups[0]!.status).toBe("verified");
    expect(inspected.backups[0]!.files).toHaveLength(2);
    const manifest = inspected.backups[0]!.manifestPath;
    const raw = JSON.parse(await fs.readFile(manifest, "utf8"));
    expect(raw.formatVersion).toBe(1);
    await fs.writeFile(raw.files[0].backupPath, "tampered");
    await expect(inspectOperation(summary!.id, home)).rejects.toThrow(/Backup SHA-256 does not match/);
  });

  it.each(["missing source", "repeated source", "invalid kind"])(
    "rejects a manifest with a %s even when all listed checksums match", async (issue) => {
      const home = await fixture();
      const root = path.join(home, ".codex");
      await fs.mkdir(root);
      const files = ["first.json", "second.json"].map((name) => path.join(root, name));
      for (const file of files) await fs.writeFile(file, "{}");
      const inventory = await createMetadataInventory(files, root, home);
      const backup = await withOperation(operation(home), () =>
        createRecoveryBackup(home, inventory, files, "codex", ["selected"]));
      const [summary] = await listOperations(home);
      const manifest = JSON.parse(await fs.readFile(backup!.manifestPath, "utf8"));
      if (issue === "missing source") manifest.files.pop();
      if (issue === "repeated source") manifest.files[1].originalPath = files[0];
      if (issue === "invalid kind") manifest.files[0].kind = ["json"];
      const bytes = JSON.stringify(manifest);
      await fs.writeFile(backup!.manifestPath, bytes);
      const file = path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json");
      const record = JSON.parse(await fs.readFile(file, "utf8"));
      record.metadata[0].manifestSha256 = createHash("sha256").update(bytes).digest("hex");
      await fs.writeFile(file, JSON.stringify(record));
      await expect(inspectOperation(summary!.id, home)).rejects.toThrow(/manifest/i);
    });

  it("halts the remaining batch after an uncertain metadata write", async () => {
    const home = await fixture();
    const root = path.join(home, ".codex");
    await fs.mkdir(root);
    const file = path.join(root, "index.json");
    const other = path.join(home, "next.jsonl");
    await fs.writeFile(file, "{}");
    await fs.writeFile(other, "next");
    const inventory = await createMetadataInventory([file], root, home);
    let invoked = false;
    await withOperation(operation(home), async () => {
      const plan = createMetadataPlan({ home, inventory, changedPaths: [file], providerId: "codex", conversationIds: ["selected"],
        write: async () => { throw new Error("unknown metadata commit"); }
      });
      await plan.execute(wrapOperationTrash(async () => undefined)).catch(() => undefined);
      await expect(wrapOperationTrash(async () => { invoked = true; })([other]))
        .rejects.toThrow(/The operation failed or could not be confirmed; further changes stopped/);
    });
    expect(invoked).toBe(false);
    expect((await listOperations(home))[0]!.status).toBe("partial");
  });

  it("refuses an escaping version 1 manifest even if its journal digest matches", async () => {
    const home = await fixture();
    const root = path.join(home, ".codex");
    await fs.mkdir(root);
    const file = path.join(root, "index.json");
    await fs.writeFile(file, "{}");
    const inventory = await createMetadataInventory([file], root, home);
    await expect(withOperation(operation(home), async () => {
      const plan = createMetadataPlan({ home, inventory, changedPaths: [file], providerId: "codex", conversationIds: ["selected"],
        write: async () => { throw new Error("interrupted"); }
      });
      await plan.execute(wrapOperationTrash(async () => undefined));
    })).rejects.toThrow("interrupted");
    const [summary] = await listOperations(home);
    const inspected = await inspectOperation(summary!.id, home);
    const manifestFile = inspected.backups[0]!.manifestPath;
    const manifest = JSON.parse(await fs.readFile(manifestFile, "utf8"));
    manifest.files[0].backupPath = path.join(home, "secret.json");
    await fs.writeFile(manifest.files[0].backupPath, "secret", { mode: 0o600 });
    const contents = JSON.stringify(manifest);
    await fs.writeFile(manifestFile, contents);
    const operationFile = path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json");
    const record = JSON.parse(await fs.readFile(operationFile, "utf8"));
    record.metadata[0].manifestSha256 = createHash("sha256").update(contents).digest("hex");
    await fs.writeFile(operationFile, JSON.stringify(record));
    await expect(inspectOperation(summary!.id, home)).rejects.toThrow(/Manifest backup path is outside the allowed scope/);
    expect(await fs.readFile(manifest.files[0].backupPath, "utf8")).toBe("secret");
  });

  it("rejects damaged UTF-8 in an existing journal instead of substituting path bytes", async () => {
    const home = await fixture();
    await withOperation(operation(home), async () => undefined);
    const [summary] = await listOperations(home);
    const file = path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json");
    const bytes = await fs.readFile(file);
    const offset = bytes.indexOf("ended");
    expect(offset).toBeGreaterThan(0);
    bytes[offset] = 0xff;
    await fs.writeFile(file, bytes);
    await expect(inspectOperation(summary!.id, home)).rejects.toThrow(/invalid UTF-8/i);
    await expect(listOperations(home)).rejects.toThrow(/invalid UTF-8/i);
    expect(await fs.readFile(file)).toEqual(bytes);
  });

  it("refuses symlinks, world-readable files and escaping manifest paths", async () => {
    const home = await fixture();
    await fs.symlink(path.join(home, "elsewhere"), path.join(home, ".ai-cli-cleaner"));
    await expect(withOperation(operation(home), async () => undefined)).rejects.toThrow();
    await fs.rename(path.join(home, ".ai-cli-cleaner"), path.join(home, "old-link"));
    await withOperation(operation(home), async () => undefined);
    const [summary] = await listOperations(home);
    const file = path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json");
    await fs.chmod(file, 0o644);
    await expect(inspectOperation(summary!.id, home)).rejects.toThrow();
    await expect(inspectOperation("../escape", home)).rejects.toThrow();
  });
});
