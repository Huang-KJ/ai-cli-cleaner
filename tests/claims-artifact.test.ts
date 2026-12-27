import { appendFileSync, renameSync } from "node:fs";
import { cp, mkdir, readFile, realpath, writeFile, chmod, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fixtureHomeAlias, fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const { verifyClaimArtifact, claimCommand } = createRequire(import.meta.url)("../lib/claim-helper.cjs") as {
  verifyClaimArtifact(root?: string): string;
  claimCommand(root?: string, platform?: string): { binary: string; args: string[] };
};

describe("bounded native artifact reads", () => {
  it.each(["short read", "early EOF", "growth", "replacement", "before open", "read error"])("handles %s and closes the descriptor", async (scenario) => {
    const fixture = await fixtureTemp(path.join(tmpdir(), "cleaner-artifact-read-"));
    // 即使測試機的 TMPDIR 已是實體路徑，也要涵蓋用上層目錄別名呼叫驗證器的情況。
    const { path: root, root: aliasRoot } = await fixtureHomeAlias(fixture);
    const vendor = path.join(await realpath(root), "vendor");
    const file = path.join(vendor, "claims-provenance.json");
    try {
      expect(path.dirname(vendor)).not.toBe(root);
      await mkdir(vendor);
      await mkdir(path.join(root, "native"));
      await cp(new URL("../native/claims.m", import.meta.url), path.join(root, "native/claims.m"));
      await cp(new URL("../vendor/macos-claims", import.meta.url), path.join(vendor, "macos-claims"));
      const original = await readFile(new URL("../vendor/claims-provenance.json", import.meta.url));
      await writeFile(file, original);
      await writeFile(file + ".new", original);

      // 共用 CJS 模組實際使用的 fs，僅干預這份合成來源的描述元。
      const fs = createRequire(import.meta.url)("node:fs") as {
        openSync(file: string, flags: number): number;
        readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number;
        closeSync(fd: number): void;
      };
      const { openSync, readSync, closeSync } = fs;
      let descriptor: number | undefined;
      let reads = 0;
      let bytesRead = 0;
      let closes = 0;
      const replace = () => {
        renameSync(file, file + ".old");
        renameSync(file + ".new", file);
      };
      const open = vi.spyOn(fs, "openSync").mockImplementation((name, flags) => {
        if (name === file && scenario === "before open") replace();
        const fd = openSync(name, flags);
        if (name === file) descriptor = fd;
        return fd;
      });
      const close = vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
        if (fd === descriptor) {
          closes++;
          descriptor = undefined;
        }
        closeSync(fd);
      });
      const read = vi.spyOn(fs, "readSync").mockImplementation((fd, buffer, offset, length, position) => {
        if (fd !== descriptor) return readSync(fd, buffer, offset, length, position);
        reads++;
        if (scenario === "early EOF") return 0;
        if (scenario === "read error") throw new Error("Synthetic read failure.");
        const count = readSync(fd, buffer, offset, Math.min(length, 7), position);
        bytesRead += count;
        if (reads === 1 && scenario === "growth") appendFileSync(file, " ");
        if (reads === 1 && scenario === "replacement") replace();
        return count;
      });
      try {
        if (scenario === "short read") {
          expect(verifyClaimArtifact(root)).toBe(path.join(vendor, "macos-claims"));
          expect(reads).toBeGreaterThan(1);
        } else if (scenario === "before open") {
          expect(() => verifyClaimArtifact(root)).toThrow(/changed during verification/);
          expect(reads).toBe(0);
        } else {
          expect(() => verifyClaimArtifact(root)).toThrow(/Native claim artifact verification failed/);
          expect(reads).toBeGreaterThan(0);
        }
        expect(bytesRead).toBeLessThanOrEqual(original.length);
        expect(descriptor).toBeUndefined();
        expect(closes).toBe(1);
      } finally {
        read.mockRestore();
        close.mockRestore();
        open.mockRestore();
      }
    } finally {
      if (aliasRoot) await fixtureTrash(aliasRoot, { recursive: true });
      await fixtureTrash(fixture, { recursive: true });
    }
  });

  it.each(["oversized", "directory"])("rejects %s provenance before opening it", async (scenario) => {
    const root = await fixtureTemp(path.join(tmpdir(), "cleaner-artifact-format-"));
    const file = path.join(await realpath(root), "vendor", "claims-provenance.json");
    try {
      await mkdir(path.dirname(file));
      if (scenario === "directory") await mkdir(file);
      else await writeFile(file, Buffer.alloc(4097));
      const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
      const open = vi.spyOn(fs, "openSync");
      try {
        expect(() => verifyClaimArtifact(root)).toThrow(/Invalid native claim artifact format or size/);
        expect(open.mock.calls.some(([name]) => name === file)).toBe(false);
      } finally { open.mockRestore(); }
    } finally { await fixtureTrash(root, { recursive: true }); }
  });
});

describe("native claim provenance", () => {
  it("verifies both Linux architectures and distinguishes production inputs from tests", async () => {
    const { verifyLinuxHelper } = createRequire(import.meta.url)("../lib/linux-helper.cjs");
    const root = await fixtureTemp(path.join(tmpdir(), "cleaner-linux-artifact-"));
    try {
      await cp(new URL("../native/linux-helper", import.meta.url), path.join(root, "native/linux-helper"), { recursive: true });
      await mkdir(path.join(root, "vendor"));
      for (const name of ["linux-helper-provenance.json", "linux-helper-arm64", "linux-helper-x64"]) {
        await cp(new URL(`../vendor/${name}`, import.meta.url), path.join(root, "vendor", name));
      }
      const sources = path.join(root, "native/linux-helper");
      await writeFile(path.join(sources, "extra_test.go"), "package main\n");
      const physicalRoot = await realpath(root);
      for (const arch of ["arm64", "x64"]) {
        expect(verifyLinuxHelper(root, arch)).toBe(path.join(physicalRoot, "vendor", `linux-helper-${arch}`));
      }
      await writeFile(path.join(sources, "main.go"), "package main\n");
      expect(() => verifyLinuxHelper(root, "x64")).toThrow(/source differs/);
      await writeFile(path.join(sources, "extra.go"), "package main\n");
      expect(() => verifyLinuxHelper(root, "arm64")).toThrow(/source files differ/);
      await writeFile(path.join(sources, "extra.s"), "unexpected");
      expect(() => verifyLinuxHelper(root, "x64")).toThrow(/Unexpected file/);
    } finally { await fixtureTrash(root, { recursive: true }); }
  });

  it("verifies the pinned source and universal executable without running either", () => {
    expect(verifyClaimArtifact()).toMatch(/vendor\/macos-claims$/);
  });
  it("selects the claim helper command by platform", () => {
    expect(() => claimCommand(undefined, "win32")).toThrow("Native path claims are only supported on macOS and Linux.");
    expect(claimCommand(undefined, "darwin")).toEqual({ binary: verifyClaimArtifact(), args: [] });
  });
  it.skipIf(process.platform !== "linux")("uses the Linux helper's claims subcommand on Linux", () => {
    expect(claimCommand()).toEqual({ binary: expect.stringMatching(/\/vendor\/linux-helper-(?:x64|arm64)$/), args: ["claims"] });
  });
  it.each(["source", "binary", "provenance", "permissions", "symlink"])("rejects isolated %s changes", async (kind) => {
    const root = await fixtureTemp(path.join(tmpdir(), "cleaner-claim-artifact-"));
    try {
      await mkdir(path.join(root, "native"));
      await mkdir(path.join(root, "vendor"));
      await cp(new URL("../native/claims.m", import.meta.url), path.join(root, "native", "claims.m"));
      await cp(new URL("../vendor/macos-claims", import.meta.url), path.join(root, "vendor", "macos-claims"));
      await cp(new URL("../vendor/claims-provenance.json", import.meta.url), path.join(root, "vendor", "claims-provenance.json"));
      if (kind === "source") await writeFile(path.join(root, "native", "claims.m"), "modified source");
      if (kind === "binary") await writeFile(path.join(root, "vendor", "macos-claims"), "modified executable");
      if (kind === "provenance") await writeFile(path.join(root, "vendor", "claims-provenance.json"), "{}");
      if (kind === "permissions") await chmod(path.join(root, "vendor", "macos-claims"), 0o600);
      if (kind === "symlink") {
        await fixtureTrash(path.join(root, "native", "claims.m"));
        await symlink(new URL("../native/claims.m", import.meta.url), path.join(root, "native", "claims.m"));
      }
      expect(() => verifyClaimArtifact(root)).toThrow(/Native claim artifact verification failed/);
    } finally { await fixtureTrash(root, { recursive: true, force: true }); }
  });
});
