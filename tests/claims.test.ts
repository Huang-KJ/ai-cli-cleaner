import { mkdir, writeFile, readFile, lstat, link, access, chmod, symlink, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { claimPaths, snapshotClaimIdentity } from "../src/fs/claims.js";
import { fixtureHomeAlias, fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { withOperation, listOperations, inspectOperation, wrapOperationTrash } from "../src/recovery/operations.js";
import { moveToSystemTrash } from "../src/fs/trash.js";
import { rename } from "node:fs/promises";
import { cleanEntries } from "../src/cleaners/clean.js";

describe("anchored private claims", () => {
  it("keeps a temporary claim inspectable when TMPDIR switches from an alias to the physical directory", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    const temporary = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-alias-"));
    const alias = await fixtureHomeAlias(temporary);
    try {
      vi.stubEnv("TMPDIR", alias.path);
      const source = path.join(alias.path, "source.json");
      await writeFile(source, "{}");
      await withOperation({ home, kind: "clean", target: ["codex"] }, async () => {
        const claim = await claimPaths(alias.path, [{ path: source, identity: snapshotClaimIdentity(source) }]);
        await claim.rollback();
      });
      const [summary] = await listOperations(home);
      const physical = await realpath(temporary);
      vi.stubEnv("TMPDIR", physical);
      const inspection = await inspectOperation(summary!.id, home);
      expect(inspection.claims[0]).toMatchObject({ status: "recorded", state: "restored",
        targets: [expect.objectContaining({ source: path.join(physical, "source.json") })] });
      const file = path.join(home, ".ai-cli-cleaner", "operations", summary!.id, "operation.json");
      const journal = JSON.parse(await readFile(file, "utf8"));
      journal.claims[0].paths = [source];
      await writeFile(file, JSON.stringify(journal));
      expect((await inspectOperation(summary!.id, home)).claims[0]).toMatchObject({ status: "pending" });
    } finally {
      vi.unstubAllEnvs();
      if (alias.root) await fixtureTrash(alias.root, { recursive: true });
      await fixtureTrash(temporary, { recursive: true });
      await fixtureTrash(home, { recursive: true });
    }
  });

  it.each(["different source", "duplicate slot", "spurious shortened slot", "missing target", "duplicate state"])(
    "rejects a claim with a %s before showing manual recovery mappings", async (issue) => {
      const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
      try {
        const sources = ["first", "second"].map((name) => path.join(home, name));
        for (const file of sources) await writeFile(file, "preserved");
        await withOperation({ home, kind: "clean", target: ["codex"] }, async () => {
          const claim = await claimPaths(home, sources.map((file) => ({ path: file, identity: snapshotClaimIdentity(file) })));
          await claim.rollback();
        });
        const [summary] = await listOperations(home);
        const { claims } = await inspectOperation(summary!.id, home);
        const file = claims[0]!.recordPath;
        const record = JSON.parse(await readFile(file, "utf8"));
        if (issue === "different source") record.targets[0].source = path.join(home, "unrelated");
        if (issue === "duplicate slot") record.targets[1].slot = record.targets[0].slot;
        if (issue === "spurious shortened slot") record.targets[0].slot = "000-item-11111111-1111-4111-9111-111111111111";
        if (issue === "missing target") record.targets.pop();
        const text = issue === "duplicate state" ? '{"state":"held",' + JSON.stringify(record).slice(1) : JSON.stringify(record);
        await writeFile(file, text);
        await expect(inspectOperation(summary!.id, home)).rejects.toThrow(/claim/i);
        for (const source of sources) expect(await readFile(source, "utf8")).toBe("preserved");
      } finally { await fixtureTrash(home, { recursive: true }); }
    });

  it.each(["a".repeat(242), "測".repeat(84), "x".repeat(255)])(
    "keeps long names recoverable and allows room for a Trash collision suffix (%#)", async (name) => {
      const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
      try {
        const source = path.join(home, name);
        await writeFile(source, "synthetic content");
        const physicalSource = await realpath(source);
        const identity = snapshotClaimIdentity(source);
        const claim = await withOperation({ home, kind: "clean", target: ["codex"] },
          () => claimPaths(home, [{ path: source, identity }]));
        const held = claim.files.get(source)!;
        const data = JSON.parse(await readFile(path.join(claim.directory, "claim.json"), "utf8"));
        expect(data.targets).toEqual([expect.objectContaining({ source: physicalSource, slot: path.basename(held) })]);
        const [summary] = await listOperations(home);
        expect((await inspectOperation(summary!.id, home)).claims[0]?.targets).toEqual(data.targets);
        expect(Buffer.byteLength(`${path.basename(held)}.10000.trashinfo`)).toBeLessThanOrEqual(255);
        await claim.rollback();
        expect(snapshotClaimIdentity(source).inode).toBe(identity.inode);
        expect(await readFile(source, "utf8")).toBe("synthetic content");
      } finally { await fixtureTrash(home, { recursive: true }); }
    });

  it.each([["a", "a"], ["a", "a/b/c"], ["a/b/c", "a"]])(
    "rejects overlapping targets %s and %s in either order before the helper runs", async (first, second) => {
      const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
      try {
        await mkdir(path.join(home, "a", "b"), { recursive: true });
        const file = path.join(home, "a", "b", "c");
        await writeFile(file, "unchanged");
        const targets = [first, second].map((name) => {
          const source = path.join(home, name);
          return { path: source, identity: snapshotClaimIdentity(source) };
        });
        await expect(claimPaths(home, targets)).rejects.toThrow("Claim sources cannot overlap.");
        expect(await readFile(file, "utf8")).toBe("unchanged");
      } finally { await fixtureTrash(home, { recursive: true }); }
    });

  it("allows siblings and similar prefixes, even when intermediate directories are missing", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const targets = ["a", "a-long/b", "a-long/c"].map((name) => ({ path: path.join(home, name) }));
      const claim = await claimPaths(home, targets);
      expect(claim.files.size).toBe(0);
      await claim.rollback();
    } finally { await fixtureTrash(home, { recursive: true }); }
  });

  it.skipIf(process.platform !== "linux").each([false, true])(
    "recovers a real Linux claim with its original identity when Trash is blocked=%s", async (blocked) => {
      const home = await fixtureTemp(path.join(tmpdir(), "cleaner-linux-trash-"));
      const data = path.join(home, "data");
      const trash = path.join(data, "Trash");
      const file = path.join(home, "合成 % 資料.jsonl");
      // 只使用本次合成資料夾中的 FreeDesktop 垃圾桶。
      vi.stubEnv("XDG_DATA_HOME", data);
      try {
        await mkdir(trash, { recursive: true, mode: 0o700 });
        if (blocked) await chmod(trash, 0o777);
        await writeFile(file, "original\n");
        const before = snapshotClaimIdentity(file);
        const run = withOperation({ home, kind: "clean", target: ["grok"] }, () =>
          wrapOperationTrash(moveToSystemTrash)([file], new Map([[file, before]])));
        if (blocked) await expect(run).rejects.toThrow(/Trash operation failed/);
        else await run;
        const [summary] = await listOperations(home);
        const { operation, claims } = await inspectOperation(summary!.id, home);
        expect(operation.status).toBe(blocked ? "partial" : "succeeded");
        expect(operation.uncertainPaths).toEqual(blocked ? [file] : []);
        expect(operation.helperFailed).toBe(blocked);
        expect(claims).toHaveLength(1);
        const claim = claims[0]!;
        expect(claim.state).toBe(blocked ? "claimed" : "trashed");
        expect(claim.targets).toEqual([expect.objectContaining({ source: file })]);
        const { slot } = claim.targets![0] as { slot: string };
        const held = path.join(claim.directory, "original", slot);
        const from = blocked ? held : path.join(trash, "files", slot);
        if (!blocked) {
          const info = await readFile(path.join(trash, "info", slot + ".trashinfo"), "utf8");
          expect(decodeURIComponent(/^Path=(.+)$/m.exec(info)![1]!)).toBe(held);
        }
        await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
        expect(snapshotClaimIdentity(from)).toMatchObject({ device: before.device, inode: before.inode });
        await rename(from, file);
        expect(await readFile(file, "utf8")).toBe("original\n");
      } finally {
        vi.unstubAllEnvs();
        await fixtureTrash(home, { recursive: true });
      }
    }
  );

  it("mutates only a private copy and preserves a late hard-link alias", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source.db");
      const alias = path.join(home, "alias.db");
      await writeFile(source, "original");
      const identity = snapshotClaimIdentity(source);
      await link(source, alias);
      const claim = await claimPaths(home, [{ path: source, identity }]);
      expect(await readFile(claim.files.get(source)!, "utf8")).toBe("original");
      await mkdir(path.join(claim.directory, "work"), { mode: 0o700 });
      const work = path.join(claim.directory, "work", "source.db");
      await writeFile(work, "selected deletion", { mode: 0o600 });
      await claim.publish(new Map([[source, work]]));
      expect(await readFile(source, "utf8")).toBe("selected deletion");
      expect(await readFile(alias, "utf8")).toBe("original");
      expect((await lstat(source)).nlink).toBe(1);
      expect(await readFile(claim.files.get(source)!, "utf8")).toBe("original");
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("restores a mismatched leaf without discarding the replacement", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source");
      await writeFile(source, "replacement");
      const identity = snapshotClaimIdentity(source);
      identity.inode += 1;
      await expect(claimPaths(home, [{ path: source, identity }])).rejects.toThrow(/identity|changed/i);
      expect(await readFile(source, "utf8")).toBe("replacement");
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("never overwrites a new leaf during publish or rollback", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source");
      await writeFile(source, "original");
      const claim = await claimPaths(home, [{ path: source, identity: snapshotClaimIdentity(source) }]);
      await writeFile(source, "new concurrent object");
      await mkdir(path.join(claim.directory, "work"), { mode: 0o700 });
      const work = path.join(claim.directory, "work", "source");
      await writeFile(work, "edited", { mode: 0o600 });
      await expect(claim.publish(new Map([[source, work]]))).rejects.toThrow(/publish|exists/i);
      await expect(claim.rollback()).rejects.toThrow(/rollback|exists/i);
      expect(await readFile(source, "utf8")).toBe("new concurrent object");
      expect(await readFile(claim.files.get(source)!, "utf8")).toBe("original");
      await access(path.join(claim.directory, "claim.json"));
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("checks absent sidecars even when there is no replacement to publish", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source.db");
      const sidecar = `${source}-wal`;
      await writeFile(source, "original");
      const claim = await claimPaths(home, [{ path: source, identity: snapshotClaimIdentity(source) }, { path: sidecar }]);
      await writeFile(sidecar, "concurrent sidecar");
      await expect(claim.publish(new Map())).rejects.toThrow(/publish|appeared/i);
      expect(await readFile(sidecar, "utf8")).toBe("concurrent sidecar");
      expect(await readFile(claim.files.get(source)!, "utf8")).toBe("original");
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("guards the first missing optional parent without creating it", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const missing = path.join(home, "optional", "sqlite", "source.db");
      const claim = await claimPaths(home, [{ path: missing }]);
      expect(claim.files.size).toBe(0);
      await expect(access(path.join(home, "optional"))).rejects.toMatchObject({ code: "ENOENT" });
      await mkdir(path.join(home, "optional"));
      await expect(claim.publish(new Map())).rejects.toThrow(/appeared/i);
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("refuses staging below an unsafe writable home before moving a source", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source");
      await writeFile(source, "preserved");
      await chmod(home, 0o777);
      await expect(claimPaths(home, [{ path: source, identity: snapshotClaimIdentity(source) }])).rejects.toThrow(/writable|trusted/i);
      expect(await readFile(source, "utf8")).toBe("preserved");
    } finally { await chmod(home, 0o700); await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it.each(["physical", "alias"])("links durable claim recovery before the Trash helper runs (home path: %s)", async (kind) => {
    const root = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    const alias = kind === "alias" ? await fixtureHomeAlias(root) : undefined;
    const home = alias?.path ?? await realpath(root);
    try {
      expect(home === await realpath(root)).toBe(kind === "physical");
      const source = path.join(home, "source");
      await writeFile(source, "approved");
      const physicalSource = await realpath(source);
      const expected = new Map([[source, snapshotClaimIdentity(source)]]);
      await withOperation({ home, kind: "clean", target: ["codex"] }, async () => {
        await wrapOperationTrash((paths, identities) => moveToSystemTrash(paths, identities!, {
          run: async (_binary, files) => {
            expect(files[0]).toContain("/.ai-cli-cleaner/recovery/");
            expect(files[0]).toContain("/original/000-source");
            const [summary] = await listOperations(home);
            const inspected = await inspectOperation(summary!.id, home);
            expect(inspected.claims).toHaveLength(1);
            expect(inspected.claims[0]?.state).toBe("claimed");
            expect(inspected.operation.plannedPaths).toEqual([source]);
            expect(inspected.operation.claims?.[0]?.paths).toEqual([physicalSource]);
            expect(inspected.claims[0]?.targets).toEqual([
              expect.objectContaining({ source: physicalSource, slot: "000-source" })
            ]);
            await rename(files[0]!, path.join(home, "trash-result"));
          }
        }))([source], expected);
      });
      const [summary] = await listOperations(home);
      expect((await inspectOperation(summary!.id, home)).claims[0]?.state).toBe("trashed");
      expect(await readFile(path.join(home, "trash-result"), "utf8")).toBe("approved");
    } finally {
      if (alias?.root) await fixtureTrash(alias.root, { recursive: true });
      await fixtureTrash(root, { recursive: true, force: true });
    }
  });

  it("carries the original approved identity across operation journal waits", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source");
      await writeFile(source, "approved");
      const expected = new Map([[source, snapshotClaimIdentity(source)]]);
      await rename(source, path.join(home, "approved-original"));
      await writeFile(source, "unapproved replacement");
      let invoked = false;
      await expect(withOperation({ home, kind: "clean", target: ["codex"] }, () =>
        wrapOperationTrash((paths, identities) => moveToSystemTrash(paths, identities!, {
          run: async () => { invoked = true; }
        }))([source], expected))).rejects.toThrow(/identity changed/);
      expect(invoked).toBe(false);
      expect(await readFile(source, "utf8")).toBe("unapproved replacement");
      expect(await readFile(path.join(home, "approved-original"), "utf8")).toBe("approved");
      const [summary] = await listOperations(home);
      expect((await inspectOperation(summary!.id, home)).claims[0]?.state).toBe("restored");
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it.each(["directory", "symlink"])("rejects a replaced source ancestor during publish (%s)", async (kind) => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const parent = path.join(home, "provider");
      const outside = path.join(home, "outside");
      await mkdir(parent); await mkdir(outside);
      const source = path.join(parent, "source");
      await writeFile(source, "original");
      const claim = await claimPaths(home, [{ path: source, identity: snapshotClaimIdentity(source) }]);
      await mkdir(path.join(claim.directory, "work"), { mode: 0o700 });
      const work = path.join(claim.directory, "work", "source");
      await writeFile(work, "changed", { mode: 0o600 });
      await rename(parent, `${parent}-original`);
      if (kind === "directory") await mkdir(parent);
      else await symlink(outside, parent);
      await writeFile(path.join(kind === "directory" ? parent : outside, "source"), "unapproved");
      await expect(claim.publish(new Map([[source, work]]))).rejects.toThrow(/parent directory/i);
      expect(await readFile(path.join(kind === "directory" ? parent : outside, "source"), "utf8")).toBe("unapproved");
      expect(await readFile(claim.files.get(source)!, "utf8")).toBe("original");
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("reports a held source as failed when Trash fails after the safe claim", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    try {
      const source = path.join(home, "source");
      await writeFile(source, "preserved in holding");
      const identity = snapshotClaimIdentity(source);
      const entry = { providerId: "codex" as const, providerName: "Codex", pattern: source, path: source,
        exists: true, sizeBytes: identity.sizeBytes!, identity: { ...identity, kind: "file" as const,
          sizeBytes: identity.sizeBytes!, modifiedMs: identity.modifiedMs! } };
      const result = await withOperation({ home, kind: "clean", target: ["codex"] }, () => cleanEntries([entry], {
        checkOpenPaths: async () => ({ supported: true, openPaths: [] }),
        trash: wrapOperationTrash((paths, expected) => moveToSystemTrash(paths, expected!, {
          run: async () => { throw new Error("synthetic helper failure"); }
        }))
      }));
      expect(result.deleted).toEqual([]);
      expect(result.failures).toHaveLength(1);
      const [summary] = await listOperations(home);
      const inspected = await inspectOperation(summary!.id, home);
      expect(inspected.operation.status).toBe("partial");
      const claim = inspected.claims[0]!;
      const target = claim.targets![0] as { slot: string };
      expect(await readFile(path.join(claim.directory, "original", target.slot), "utf8")).toBe("preserved in holding");
    } finally { await fixtureTrash(home, { recursive: true, force: true }); }
  });

  it("links temporary-copy cleanup inside a home operation without claiming it as a home source", async () => {
    const home = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-"));
    const temporary = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-copy-"));
    let directory: string | undefined;
    try {
      const source = path.join(temporary, "copy");
      await writeFile(source, "private preflight copy");
      await withOperation({ home, kind: "clean", target: ["codex"] }, async () => {
        await moveToSystemTrash([source], new Map([[source, snapshotClaimIdentity(source)]]), {
          run: async (_binary, files) => { await rename(files[0]!, path.join(temporary, "trash-result")); }
        });
      });
      const [summary] = await listOperations(home);
      const inspected = await inspectOperation(summary!.id, home);
      directory = inspected.claims[0]!.directory;
      expect(inspected.operation.claims?.[0]?.home).toBe(await realpath(tmpdir()));
      expect(inspected.claims[0]?.state).toBe("trashed");
      expect(await readFile(path.join(temporary, "trash-result"), "utf8")).toBe("private preflight copy");
      // 變更暫存根後不能開啟舊根的未驗證內容，也不應失去其餘操作日誌。
      await writeFile(path.join(directory, "claim.json"), "no longer trusted");
      vi.stubEnv("TMPDIR", home);
      const later = await inspectOperation(summary!.id, home);
      expect(later.claims[0]).toMatchObject({ directory, status: "pending" });
      expect(later.claims[0]?.targets).toBeUndefined();
      expect(later.instructions.join(" ")).toMatch(/temporary root/i);
    } finally {
      vi.unstubAllEnvs();
      if (directory) await rename(directory, path.join(temporary, "completed-claim"));
      await fixtureTrash(home, { recursive: true, force: true });
      await fixtureTrash(temporary, { recursive: true, force: true });
    }
  });
});
