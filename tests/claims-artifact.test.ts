import { cp, mkdir, realpath, writeFile, chmod, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";

const { verifyClaimArtifact, claimCommand } = createRequire(import.meta.url)("../lib/claim-helper.cjs") as {
  verifyClaimArtifact(root?: string): string;
  claimCommand(root?: string, platform?: string): { binary: string; args: string[] };
};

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
