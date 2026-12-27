import { createHash } from "node:crypto";
import { rename, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fixtureTemp, fixtureTrash } from "./helpers/fixture-trash.js";
import { describe, expect, it, vi } from "vitest";

const { draftReleaseCommands, assertReleaseCommit, draftSnapshot, prepareDraft, readReleaseFiles } = await import(new URL("../scripts/draft-release.mjs", import.meta.url).href) as {
  readReleaseFiles: (filename: string, directory: string) => {
    archive: Buffer; checksums: Buffer; assertUnchanged: () => void;
  };
  draftReleaseCommands: (pages: unknown, pkg: unknown, lock: unknown, tag: string | undefined, repository: string, commit: string) => string[][];
  assertReleaseCommit: (tag: string, commit: string, head: string, reference: unknown, readTag: (sha: string) => unknown) => void;
  draftSnapshot: (pages: unknown, release: { filename: string; prerelease: boolean }, tag: string,
    archive: Buffer, checksums: Buffer) => unknown;
  prepareDraft: (options: {
    pkg: unknown; lock: unknown; tag: string; repository: string; commit: string;
    readHead: () => string; run: (args: string[]) => string; archive: Buffer; checksums: Buffer;
  }) => unknown;
};
const repository = "Huang-KJ/ai-cli-cleaner";
const commit = "a".repeat(40);
const name = "ai-cli-cleaner";
const metadata = (version: string) => ({ pkg: { name, version }, lock: { name, version, packages: { "": { name, version } } } });
function plan(version: string, pages: unknown = [[]]) {
  const { pkg, lock } = metadata(version);
  return draftReleaseCommands(pages, pkg, lock, `v${version}`, repository, commit);
}
const existing = (prerelease: boolean) => ({ id: 42, tag_name: prerelease ? "v1.2.3-beta.1" : "v1.2.3",
  name: "Prepared release", draft: true, prerelease, published_at: null, target_commitish: "b".repeat(40) });

describe("unpublished GitHub release channel contract", () => {
  it("prepares a stable draft without marking it prerelease", () => {
    const commands = plan("1.2.3");
    expect(commands).toHaveLength(1);
    expect(commands[0]).toEqual(["release", "create", "v1.2.3", "release/ai-cli-cleaner-1.2.3.tgz", "release/SHA256SUMS",
      "--repo", repository, "--draft", "--target", commit, "--verify-tag", "--generate-notes", "--title", "v1.2.3"]);
  });

  it("prepares a beta draft and retains build metadata in tag and artifact name", () => {
    const commands = plan("1.2.3-beta.1+build.01");
    expect(commands[0]).toContain("--prerelease");
    expect(commands[0]).toContain("--draft");
    expect(commands[0]).toContain("v1.2.3-beta.1+build.01");
    expect(commands[0]).toContain("release/ai-cli-cleaner-1.2.3-beta.1+build.01.tgz");
  });

  it.each([false, true])("requests the current commit for a matching draft with a different target (%s)", (prerelease) => {
    const item = existing(prerelease);
    const commands = plan(prerelease ? "1.2.3-beta.1" : "1.2.3", [[{ tag_name: "v0.1.0" }], [item]]);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toEqual(["api", "--method", "PATCH", `repos/${repository}/releases/42`,
      "-f", `tag_name=${item.tag_name}`, "-f", `target_commitish=${commit}`, "-f", "name=Prepared release",
      "-F", "draft=true", "-F", `prerelease=${prerelease}`]);
    expect(commands[1]).toEqual(["release", "upload", item.tag_name,
      `release/ai-cli-cleaner-${item.tag_name.slice(1)}.tgz`, "release/SHA256SUMS", "--repo", repository, "--clobber"]);
  });

  it.each([
    { ...existing(false), prerelease: true },
    { ...existing(false), draft: false, published_at: "2026-10-14T00:00:00Z" },
    { ...existing(false), published_at: "2026-10-14T00:00:00Z" },
    { ...existing(false), id: 0 }
  ])("refuses mismatched, published, or malformed existing releases", (item) => {
    expect(() => plan("1.2.3", [[item]])).toThrow("not an unpublished draft");
  });

  it("refuses duplicate versions instead of choosing an arbitrary draft", () => {
    expect(() => plan("1.2.3", [[existing(false)], [existing(false)]])).toThrow("not an unpublished draft");
  });

  it.each([null, {}, [], [null], [[null]], [[{ id: 42 }]]])("refuses incomplete API responses", (pages) => {
    expect(() => plan("1.2.3", pages)).toThrow("Could not parse");
  });

  it("requires exact version/tag alignment and a verified workflow commit", () => {
    const { pkg, lock } = metadata("1.2.3");
    expect(() => draftReleaseCommands([[]], pkg, lock, "v9.0.0", repository, commit)).toThrow("release tag");
    expect(() => draftReleaseCommands([[]], pkg, lock, undefined, repository, commit)).toThrow("repository/tag/commit");
    expect(() => draftReleaseCommands([[]], pkg, lock, "v1.2.3", repository, "main")).toThrow("repository/tag/commit");
  });
});

describe("draft handoff after upload", () => {
  const archive = Buffer.from("synthetic archive");
  const filename = "ai-cli-cleaner-1.2.3-beta.1.tgz";
  const checksums = Buffer.from(`${createHash("sha256").update(archive).digest("hex")}  ${filename}\n`);
  const asset = (id: number, name: string, bytes: Buffer) => ({
    id, name, state: "uploaded", size: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  });
  const draft = { ...existing(true), assets: [asset(8, filename, archive), asset(9, "SHA256SUMS", checksums)] };
  const snapshot = (item: unknown) => draftSnapshot([[item]], { filename, prerelease: true }, draft.tag_name, archive, checksums);

  it.each([filename, "SHA256SUMS"])("rechecks bytes, type and size before using %s", async (changed) => {
    const directory = await fixtureTemp(path.join(tmpdir(), "cleaner-release-"));
    try {
      await writeFile(path.join(directory, filename), archive);
      await writeFile(path.join(directory, "SHA256SUMS"), checksums);
      const file = path.join(directory, changed);
      const initial = readReleaseFiles(filename, directory);
      expect(initial.archive).toEqual(archive);
      expect(initial.checksums).toEqual(checksums);
      expect(() => initial.assertUnchanged()).not.toThrow();
      const bytes = changed === filename ? archive : checksums;
      await writeFile(file, Buffer.alloc(bytes.length, 1));
      expect(() => initial.assertUnchanged()).toThrow("Release files changed");
      await truncate(file, changed === filename ? 64 * 1024 * 1024 + 1 : 4097);
      expect(() => initial.assertUnchanged()).toThrow(/Invalid release artifact/);
      await writeFile(file, bytes);
      await rename(file, file + ".old");
      await symlink(file + ".old", file);
      expect(() => initial.assertUnchanged()).toThrow(/Invalid release artifact/);
      expect(() => readReleaseFiles(filename, directory)).toThrow(/Invalid release artifact/);
    } finally { await fixtureTrash(directory); }
  });

  it.each([
    ["different archive", Buffer.from("other bytes"), checksums],
    ["different filename", archive, Buffer.from(checksums.toString().replace("beta.1", "beta.2"))],
    ["extra line", archive, Buffer.concat([checksums, Buffer.from("\n")])],
    ["missing line ending", archive, checksums.subarray(0, -1)]
  ] as const)("rejects a checksum with %s before making any request", (_, bytes, sums) => {
    const run = vi.fn((args: string[]) => {
      if (args[1] === "--paginate") return JSON.stringify([[draft]]);
      if (args[1]?.includes("git/ref/tags/")) {
        return JSON.stringify({ ref: `refs/tags/${draft.tag_name}`, object: { type: "commit", sha: commit } });
      }
      return "";
    });
    const readHead = vi.fn(() => commit);
    expect(() => prepareDraft({ ...metadata("1.2.3-beta.1"), tag: draft.tag_name, repository,
      commit, readHead, run, archive: bytes, checksums: sums })).toThrow("does not match SHA256SUMS");
    expect(run).not.toHaveBeenCalled();
    expect(readHead).not.toHaveBeenCalled();
  });

  it("checks HEAD and the remote annotated tag again before replacing assets", () => {
    const calls: string[] = [];
    const annotated = "b".repeat(40);
    const reference = `repos/${repository}/git/ref/tags/${draft.tag_name}`;
    const lookup = `repos/${repository}/git/tags/${annotated}`;
    const readHead = () => { calls.push("HEAD"); return commit; };
    const run = (args: string[]) => {
      if (args[1] === "--paginate") {
        calls.push("pages");
        return JSON.stringify([[draft]]);
      }
      if (args[1] === reference) {
        calls.push("ref");
        return JSON.stringify({ ref: `refs/tags/${draft.tag_name}`, object: { type: "tag", sha: annotated } });
      }
      if (args[1] === lookup) {
        calls.push("tag");
        return JSON.stringify({ sha: annotated, object: { type: "commit", sha: commit } });
      }
      calls.push(args[0] === "api" ? args[2]! : args[1]!);
      return "";
    };
    expect(prepareDraft({ ...metadata("1.2.3-beta.1"), tag: draft.tag_name, repository,
      commit, readHead, run, archive, checksums })).toEqual(snapshot(draft));
    expect(calls).toEqual(["pages", "HEAD", "ref", "tag", "PATCH", "HEAD", "ref", "tag", "pages", "upload", "pages"]);
  });

  it.each(["replaced", "published", "missing"])("refuses upload when a draft is %s after PATCH", (change) => {
    const writes: string[] = [];
    const replacement = change === "replaced" ? { ...draft, id: 43 } : { ...draft, draft: false };
    const run = (args: string[]) => {
      if (args[1] === "--paginate") {
        return JSON.stringify([writes.length ? (change === "missing" ? [] : [replacement]) : [draft]]);
      }
      if (args[1]?.includes("git/ref/tags/")) {
        return JSON.stringify({ ref: `refs/tags/${draft.tag_name}`, object: { type: "commit", sha: commit } });
      }
      writes.push(args[0] === "api" ? args[2]! : args[1]!);
      return "";
    };
    expect(() => prepareDraft({ ...metadata("1.2.3-beta.1"), tag: draft.tag_name, repository,
      commit, readHead: () => commit, run, archive, checksums })).toThrow(/draft/i);
    expect(writes).toEqual(["PATCH"]);
  });

  it("records the reported target and both uploaded asset IDs for the prerelease", () => {
    expect(snapshot(draft)).toEqual({ id: 42, target: draft.target_commitish, archiveId: 8, checksumsId: 9 });
  });

  it("refuses to hand off an incomplete upload or duplicate asset ID", () => {
    expect(() => snapshot({ ...draft, assets: [draft.assets[0]] })).toThrow(/draft/i);
    expect(() => snapshot({ ...draft, assets: [draft.assets[0], { ...draft.assets[1], id: 8 }] })).toThrow(/draft/i);
  });
});

describe("release commit guard", () => {
  const tag = "v1.2.3+build.01";
  const ref = (type: string, sha: string) => ({ ref: `refs/tags/${tag}`, object: { type, sha } });
  const unused = () => { throw new Error("Unexpected tag lookup"); };

  it("accepts an exact lightweight tag without further requests", () => {
    expect(() => assertReleaseCommit(tag, commit, commit, ref("commit", commit), unused)).not.toThrow();
  });

  it("resolves annotated tags to the exact checked-out commit", () => {
    const first = "b".repeat(40), second = "c".repeat(40);
    const reads: string[] = [];
    assertReleaseCommit(tag, commit, commit, ref("tag", first), (sha) => {
      reads.push(sha);
      return sha === first ? { sha, object: { type: "tag", sha: second } } : { sha, object: { type: "commit", sha: commit } };
    });
    expect(reads).toEqual([first, second]);
  });

  it("refuses stale local HEAD and a moved remote tag", () => {
    expect(() => assertReleaseCommit(tag, commit, "b".repeat(40), ref("commit", commit), unused)).toThrow("HEAD does not match");
    expect(() => assertReleaseCommit(tag, commit, commit, ref("commit", "b".repeat(40)), unused)).toThrow("remote release tag moved");
  });

  it("rechecks a moved tag instead of reusing earlier verification", () => {
    const reference = ref("commit", commit);
    assertReleaseCommit(tag, commit, commit, reference, unused);
    reference.object.sha = "b".repeat(40);
    expect(() => assertReleaseCommit(tag, commit, commit, reference, unused)).toThrow("remote release tag moved");
  });

  it("refuses another ref, malformed SHA, or unknown object type", () => {
    expect(() => assertReleaseCommit(tag, commit, commit, { ...ref("commit", commit), ref: "refs/heads/main" }, unused)).toThrow("exact remote");
    expect(() => assertReleaseCommit(tag, commit, commit, ref("commit", commit + "\n"), unused)).toThrow("Invalid remote");
    expect(() => assertReleaseCommit(tag, commit + "\n", commit, ref("commit", commit), unused)).toThrow("HEAD does not match");
    expect(() => assertReleaseCommit(tag, commit, commit, ref("tree", commit), unused)).toThrow("safely resolve");
  });

  it("refuses cyclic, mismatched, or excessively nested annotated tags", () => {
    const annotated = "b".repeat(40);
    expect(() => assertReleaseCommit(tag, commit, commit, ref("tag", annotated), (sha) => ({ sha, object: { type: "tag", sha } }))).toThrow("safely resolve");
    expect(() => assertReleaseCommit(tag, commit, commit, ref("tag", annotated), () => ({ sha: commit }))).toThrow("Invalid annotated");
    let calls = 0;
    expect(() => assertReleaseCommit(tag, commit, commit, ref("tag", annotated), (sha) => {
      calls++;
      return { sha, object: { type: "tag", sha: calls.toString(16).padStart(40, "0") } };
    })).toThrow("safely resolve");
    expect(calls).toBe(5);
  });
});
